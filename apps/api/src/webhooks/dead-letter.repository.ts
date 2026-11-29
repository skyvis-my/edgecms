/**
 * Dead-letter persistence for webhook queue deliveries.
 *
 * Poison messages that exhaust their retry budget are persisted to the
 * `dead_deliveries` table (raw D1 SQL — the table is managed by data
 * migrations, not the Drizzle schema) instead of being silently dropped.
 * Admins can re-enqueue dead rows via the redrive endpoint.
 */

import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { deadDeliveries } from '@/database/schema/dead-deliveries.schema'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import type { WebhookQueueMessage } from './queue-producer'

export const DEAD_DELIVERIES_QUEUE_NAME = 'webhook-delivery'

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
    await db
      .prepare(
        'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
      )
      .bind(
        crypto.randomUUID(),
        input.queue ?? DEAD_DELIVERIES_QUEUE_NAME,
        JSON.stringify(input.payload),
        input.error ?? null,
        input.attempts ?? null,
        Date.now()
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

/** List dead deliveries oldest first (admin redrive preview). */
export async function listDeadDeliveries(
  db: D1Database,
  limit = 50,
  tenantId?: string
): Promise<DeadDeliveryRow[]> {
  const capped = Math.min(200, Math.max(1, Math.trunc(limit) || 50))
  const result = await db
    .prepare(
      'SELECT id, queue, payload, error, attempts, created_at FROM dead_deliveries WHERE (?2 IS NULL OR json_extract(payload, \'$.tenantId\') = ?2) ORDER BY created_at ASC LIMIT ?1'
    )
    .bind(capped, tenantId ?? null)
    .all<DeadDeliveryRow>()
  return result.results ?? []
}

async function deleteDeadDelivery(db: D1Database, id: string): Promise<void> {
  await db.prepare('DELETE FROM dead_deliveries WHERE id = ?1').bind(id).run()
}

/**
 * Re-enqueue dead deliveries onto the webhook queue and remove the rows.
 * Per-row failures are contained: a row that fails to send stays dead.
 */
export async function redriveDeadDeliveries(
  env: Pick<Env, 'DB' | 'WEBHOOK_QUEUE'>,
  opts: { limit?: number; tenantId?: string } = {}
): Promise<{ redriven: number; failed: number }> {
  const rows = await listDeadDeliveries(env.DB, opts.limit ?? 50, opts.tenantId)
  let redriven = 0
  let failed = 0
  for (const row of rows) {
    try {
      const body = JSON.parse(row.payload) as WebhookQueueMessage
      await env.WEBHOOK_QUEUE.send({ body })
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
 * issue an unbounded DELETE. Tenant scoping uses the same json_extract
 * predicate as listDeadDeliveries: pass tenantId to prune only that tenant's
 * rows; omit only for system-wide sweeps. Best-effort: returns 0 on drivers
 * that cannot serve the query.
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
        ? [sql`json_extract(${deadDeliveries.payload}, '$.tenantId') = ${opts.tenantId}`]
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
    return 0
  }
}