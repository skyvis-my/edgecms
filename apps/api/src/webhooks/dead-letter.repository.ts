/**
 * Dead-letter persistence for webhook queue deliveries.
 *
 * Poison messages that exhaust their retry budget are persisted to the
 * `dead_deliveries` table (raw D1 SQL — the table is managed by data
 * migrations, not the Drizzle schema) instead of being silently dropped.
 * Admins can re-enqueue dead rows via the redrive endpoint.
 */

import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { deadDeliveries } from '@/database/schema/dead-deliveries.schema'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import {
  isOutboxDeadLetterPayload,
  outboxRepository,
  parseOutboxDeadLetterIntent,
  retentionPruneError,
} from './outbox.repository'
import { assertQueueMessageFits } from './queue-payload-budget'
import type { WebhookQueueMessage } from './queue-producer'

export const DEAD_DELIVERIES_QUEUE_NAME = 'webhook-delivery'

/**
 * Explicit dead-letter scope. Fail-closed tenancy: redrive/list callers must
 * state what they mean — either one tenant's rows or an explicit all-tenants
 * system operation. A missing scope throws instead of silently matching every
 * tenant (the old `?2 IS NULL` "no filter when null" predicate shape).
 */
export type DeadLetterScope = { tenantId: string } | { allTenants: true }

function resolveDeadLetterScope(scope: DeadLetterScope | undefined): string | 'all' {
  if (!scope || typeof scope !== 'object') {
    throw new Error(
      'dead-letter scope required: pass { tenantId } or explicit { allTenants: true }'
    )
  }
  if ('allTenants' in scope && scope.allTenants === true) return 'all'
  const tenantId = (scope as { tenantId?: unknown }).tenantId
  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    throw new Error('dead-letter tenant scope must be a non-empty tenantId')
  }
  return tenantId
}

export type DeadDeliveryRow = {
  id: string
  queue: string
  payload: string
  error: string | null
  attempts: number | null
  created_at: number
}

/**
 * Persist an exhausted queue message. Best-effort: never throws, returns
 * false when the driver cannot serve the insert (e.g. mocks without prepare).
 */
export async function recordDeadDelivery(
  db: D1Database | undefined,
  input: {
    payload: unknown
    error?: string
    attempts?: number
    queue?: string
  }
): Promise<boolean> {
  if (!db || typeof db.prepare !== 'function') return false
  try {
    // Materialize the owning tenant into the indexed tenant_id column
    // (0037_dead_deliveries_tenant_id.sql). The payload stays the redrive
    // source of truth; tenant_id exists so tenant scoping is indexable and
    // survives any future payload-shape drift.
    const payloadTenant = (input.payload as { tenantId?: unknown } | null)?.tenantId
    const tenantId = typeof payloadTenant === 'string' && payloadTenant.length > 0 ? payloadTenant : null
    await db
      .prepare(
        'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
      )
      .bind(
        crypto.randomUUID(),
        input.queue ?? DEAD_DELIVERIES_QUEUE_NAME,
        JSON.stringify(input.payload),
        input.error ?? null,
        input.attempts ?? null,
        Date.now(),
        tenantId
      )
      .run()
    return true
  } catch (err) {
    logger.error('dead_delivery_persist_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * Deterministic dead_deliveries primary key for one logical delivery
 * (eventId + webhookId). Cloudflare Queues delivery is at-least-once, so the
 * DLQ consumer can see the same exhausted message more than once; deriving
 * the row id from the delivery identity lets the PRIMARY KEY (the only
 * unique index dead_deliveries carries) absorb the duplicate instead of
 * minting a second row per redelivery.
 */
export async function deadLetterDedupId(eventId: string, webhookId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${eventId}\0${webhookId}`)
  )
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  return `dlq-${hex}`
}

/**
 * Persist a dead delivery under a caller-supplied deterministic id,
 * idempotently: a duplicate insert is a successful no-op (the row already
 * exists), never a second row. Returns true when the row is stored OR was
 * already present, false only when storage genuinely failed (the DLQ
 * consumer then retries the message instead of acking into the void).
 * Never throws.
 */
export async function recordDeadDeliveryOnce(
  db: D1Database | undefined,
  input: {
    id: string
    payload: unknown
    error?: string
    attempts?: number
    queue?: string
  }
): Promise<boolean> {
  if (!db || typeof db.prepare !== 'function') return false
  try {
    const payloadTenant = (input.payload as { tenantId?: unknown } | null)?.tenantId
    const tenantId = typeof payloadTenant === 'string' && payloadTenant.length > 0 ? payloadTenant : null
    const result = await db
      .prepare(
        'INSERT OR IGNORE INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
      )
      .bind(
        input.id,
        input.queue ?? DEAD_DELIVERIES_QUEUE_NAME,
        JSON.stringify(input.payload),
        input.error ?? null,
        input.attempts ?? null,
        Date.now(),
        tenantId
      )
      .run()
    const changes = (result as { meta?: { changes?: unknown } } | null)?.meta?.changes
    if (typeof changes === 'number') return true
    // Drivers that report no change count: prove the row exists before the
    // caller acks — acking on an unproven write is how DLQ messages vanish.
    const existing = await db
      .prepare('SELECT id FROM dead_deliveries WHERE id = ?1')
      .bind(input.id)
      .first()
    return existing !== null && existing !== undefined
  } catch (err) {
    logger.error('dead_delivery_persist_failed', {
      id: input.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * List dead deliveries oldest first (admin redrive preview).
 * `scope` is REQUIRED (fail closed): { tenantId } lists one tenant's rows,
 * { allTenants: true } is an explicit cross-tenant system read.
 * Tenant matching prefers the indexed tenant_id column and falls back to
 * json_extract(payload,'$.tenantId') for legacy rows written before the
 * 0037 migration backfill.
 */
export async function listDeadDeliveries(
  db: D1Database,
  limit: number,
  scope: DeadLetterScope
): Promise<DeadDeliveryRow[]> {
  const resolvedScope = resolveDeadLetterScope(scope)
  const capped = Math.min(200, Math.max(1, Math.trunc(limit) || 50))
  const tenantPredicate =
    resolvedScope === 'all'
      ? ''
      : 'WHERE COALESCE(tenant_id, json_extract(payload, \'$.tenantId\')) = ?2'
  const result = await db
    .prepare(
      `SELECT id, queue, payload, error, attempts, created_at FROM dead_deliveries ${tenantPredicate} ORDER BY created_at ASC LIMIT ?1`
    )
    .bind(capped, ...(resolvedScope === 'all' ? [] : [resolvedScope]))
    .all<DeadDeliveryRow>()
  return result.results ?? []
}

async function deleteDeadDelivery(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM dead_deliveries WHERE id = ?1').bind(id).run()
}

/**
 * Re-enqueue dead deliveries and remove the rows they were recovered from.
 * Per-row failures are contained: a row that fails to re-enter the pipeline
 * stays dead.
 *
 * Two payload shapes reach this path, and they are dispatched BY CONSTRUCTION
 * rather than by casting:
 *
 * - `kind: 'outbox_intent'` (written by `outbox.routeExhausted`): the row holds
 *   the ORIGINAL event, not a queue message. Its only valid redrive is restoring
 *   the webhook_outbox row (`requeueForRedrive`), which lets `relayOutbox`
 *   rebuild a genuine `WebhookQueueMessage` from the subscriptions that exist
 *   NOW. Sending the intent itself would put a body with no webhookId /
 *   eventPayload / webhookUrl in front of the consumer (poison), and deleting
 *   the dead row right after would erase the only record that the event is owed.
 * - everything else (the consumer's rows, and legacy rows written before the
 *   tag existed) already ARE a `WebhookQueueMessage`, so they are re-sent.
 *   NOTE: untagged payloads are not shape-validated here because the committed
 *   suite pins that permissive behaviour; strict validation is reported as a
 *   follow-up instead of being smuggled in.
 *
 * A tagged row whose intent cannot be parsed stays dead (counted as failed) —
 * it is never demoted to the raw-send branch.
 *
 * In both branches the dead row is deleted ONLY after the re-enqueue is proven.
 *
 * `opts.scope` is REQUIRED (fail closed). Tenant-scoped redrives can only
 * touch that tenant's rows; a cross-tenant redrive must pass the explicit
 * { allTenants: true } marker (callers must additionally prove a genuinely
 * global principal — see webhooks.controller). `opts.limit` is clamped to
 * 1..200 (default 50) so one request cannot flood the queue.
 */
export async function redriveDeadDeliveries(
  env: Pick<Env, 'DB' | 'WEBHOOK_QUEUE'>,
  opts: { limit?: number; scope: DeadLetterScope }
): Promise<{ redriven: number; failed: number }> {
  const rows = await listDeadDeliveries(env.DB, opts.limit ?? 50, opts.scope)
  let redriven = 0
  let failed = 0
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.payload)
      if (isOutboxDeadLetterPayload(parsed)) {
        // Tagged rows belong to the OUTBOX branch even when they cannot be
        // parsed into a usable intent: they are definitely not a
        // `WebhookQueueMessage`, so the raw-send branch would poison the queue.
        const intent = parseOutboxDeadLetterIntent(parsed)
        const proven = intent !== null && (await outboxRepository.requeueForRedrive(createDb(env.DB), intent))
        if (!proven) {
          // Fail closed: the event is not recoverable, so its only durable
          // record must survive for the next attempt / for an operator.
          failed++
          incrementMetric('dead_delivery_redrive_unproven_total', {
            reason: intent === null ? 'malformed_intent' : 'requeue_unproven',
          })
          logger.warn('dead_delivery_redrive_unproven', {
            id: row.id,
            eventId: intent?.eventId ?? 'unreadable',
            tenantId: intent?.tenantScope ?? 'unknown',
            reason:
              intent === null
                ? 'dead-letter intent is incomplete or malformed'
                : 'outbox row could not be proven pending after requeue',
          })
          continue
        }
        await deleteDeadDelivery(env.DB, row.id)
        redriven++
        continue
      }

      const body = parsed as WebhookQueueMessage
      // A body that can never fit the queue cap must not be sent-and-deleted:
      // `assertQueueMessageFits` throws, so the row stays dead and the operator
      // sees the oversize warning instead of losing it.
      assertQueueMessageFits(body, { id: row.id, source: 'dead_letter_redrive' })
      await env.WEBHOOK_QUEUE.send(body, { contentType: 'json' })
      await deleteDeadDelivery(env.DB, row.id)
      redriven++
    } catch (err) {
      failed++
      logger.error('dead_delivery_redrive_failed', {
        id: row.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return { redriven, failed }
}

/**
 * Bounded pruning of webhook dead deliveries older than `olderThanDays`.
 * Deletes at most `limit` rows per call (oldest first) so a sweep can never
 * issue an unbounded DELETE. Tenant scoping prefers the indexed tenant_id
 * column with a json_extract(payload,'$.tenantId') fallback for legacy rows:
 * pass tenantId to prune only that tenant's rows; omit ONLY for explicit
 * system-wide sweeps (cron) — same convention as the outbox prune.
 * Best-effort: returns 0 on drivers that cannot serve the query.
 */
export async function pruneFailedDeadDeliveries(
  db: Database,
  opts: { olderThanDays?: number; limit?: number; tenantId?: string } = {}
): Promise<number> {
  const days = Math.min(365, Math.max(1, Math.floor(opts.olderThanDays ?? 30) || 30))
  const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 500) || 500))
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  if (typeof (db as unknown as { delete?: unknown }).delete !== 'function') return 0
  try {
    const conditions = [
      eq(deadDeliveries.queue, DEAD_DELIVERIES_QUEUE_NAME),
      lt(deadDeliveries.createdAt, cutoff),
      ...(opts.tenantId !== undefined
        ? [
            sql`COALESCE(${deadDeliveries.tenantId}, json_extract(${deadDeliveries.payload}, '$.tenantId')) = ${opts.tenantId}`,
          ]
        : []),
    ]
    const staleRows = db
      .select({ id: deadDeliveries.id })
      .from(deadDeliveries)
      .where(and(...conditions))
      .orderBy(asc(deadDeliveries.createdAt))
      .limit(limit)
    const deleted = (await db
      .delete(deadDeliveries)
      .where(inArray(deadDeliveries.id, staleRows))
      .returning({ id: deadDeliveries.id })) as Array<{ id: string }>
    return Array.isArray(deleted) ? deleted.length : 0
  } catch (err) {
    logger.warn('dead_delivery_prune_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    // Round-8 Defect 2: a failed prune must not look like a converged one
    // (was `return 0`). Same tagged-error contract as outboxRepository.pruneSent.
    throw retentionPruneError('dead_deliveries', err)
  }
}
