import { and, asc, count, desc, eq, inArray, lte, sql, type SQL } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookDeliveries, webhooks } from '@/database/schema/webhooks.schema'
import { logger } from '@/observability/logger'
import { clampCount } from '@/shared/utils/pagination'
import { retentionPruneError } from './outbox.repository'

export type WebhookRow = typeof webhooks.$inferSelect

type WebhookInsert = typeof webhooks.$inferInsert

type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect

type WebhookDeliveryInsert = typeof webhookDeliveries.$inferInsert

export type WebhookStatusSummary = {
  total: number
  enabled: number
  failed: number
  pending: number
  delivered: number
}

function resolveTenantScope(tenantId?: string): string {
  return tenantId ?? 'global'
}

/** Ceiling for per-event fanout: one event enqueues at most this many deliveries. */
export const WEBHOOK_FANOUT_CEILING = 100

/**
 * SQL form of the producer's canDeliver tenant normalization: trim, with
 * empty/NULL collapsing to 'global' (legacy rows may carry either).
 */
export function normalizedTenantScopeSql(): SQL {
  return sql`coalesce(nullif(trim(${webhooks.tenantId}), ''), 'global')`
}

export async function countEnabledByTenant(db: Database, tenantScope: string): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(webhooks)
    .where(and(eq(normalizedTenantScopeSql(), tenantScope), eq(webhooks.enabled, true)))
    .all()
  const value = rows[0]?.value
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

async function fetchSummaryRows(
  query: { all?: () => Promise<SummaryRows> } & PromiseLike<SummaryRows>
): Promise<SummaryRows> {
  return typeof query.all === 'function' ? await query.all() : await query
}

function summaryCount(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

type SummaryRows = Array<Partial<WebhookStatusSummary> & { value?: number }>

/**
 * Per-tenant webhook registration cap (mirrors MAIN). Without it N is
 * caller-controlled and every row becomes a queue message per event,
 * silently truncated at the producer fan-out ceiling instead of refused
 * at creation.
 */
export const WEBHOOK_MAX_PER_TENANT = 100

/** Max chars of refusal reason persisted on a refused delivery row (MAIN parity). */
export const WEBHOOK_REFUSAL_REASON_MAX_CHARS = 2000

function isUniqueConstraintViolation(err: unknown): boolean {
  let cause: unknown = err
  while (cause instanceof Error) {
    if (/UNIQUE constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(cause.message)) return true
    cause = cause.cause
  }
  return typeof cause === 'string' && /UNIQUE constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(cause)
}
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 30

/** Rows deleted per prune call — keeps one sweep's DELETE bounded. */
export const WEBHOOK_DELIVERY_PRUNE_MAX_ROWS = 1000

/**
 * The ONLY status eligible for deletion: finished and reconciled.
 *
 * - 'pending' (retry timer) and 'in_flight' (lease held by a worker, possibly
 *   crashed) are owed work.
 * - 'failed' is the unreconciled state the dashboard reports —
 *   `summarizeByTenant` derives its failed count from the LATEST delivery row
 *   per webhook, so deleting a 'failed' row would erase the only operator-visible
 *   proof that a webhook is broken. Recoverable payloads live in
 *   `dead_deliveries`, not here.
 */
export const WEBHOOK_DELIVERY_PRUNABLE_STATUSES = ['delivered'] as const

export const webhooksRepository = {
  async findAll(db: Database, tenantId?: string, options: { limit?: number } = {}): Promise<WebhookRow[]> {
    const tenantScope = resolveTenantScope(tenantId)
    const limit = Math.min(100, Math.max(1, options.limit ?? 100))
    return db
      .select()
      .from(webhooks)
      .where(eq(webhooks.tenantId, tenantScope))
      .orderBy(desc(webhooks.createdAt))
      .limit(limit)
      .all()
  },

  async countByTenant(db: Database, tenantId?: string): Promise<number> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return 0
    const base = db.select({ value: count() }).from(webhooks) as unknown as {
      where?: (cond: unknown) => unknown
      all?: () => Promise<Array<{ value: number }>>
    } & PromiseLike<Array<{ value: number }>>
    let rows: Array<{ value: number }>
    if (tenantId && typeof base.where === 'function') {
      const scoped = base.where(eq(webhooks.tenantId, resolveTenantScope(tenantId))) as unknown as {
        all?: () => Promise<Array<{ value: number }>>
      } & PromiseLike<Array<{ value: number }>>
      rows = typeof scoped.all === 'function' ? await scoped.all() : await scoped
    } else if (typeof base.all === 'function') {
      rows = await base.all()
    } else {
      rows = await base
    }
    const value = rows[0]?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  },

  async summarizeByTenant(db: Database, tenantId?: string): Promise<WebhookStatusSummary> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') {
      return { total: 0, enabled: 0, failed: 0, pending: 0, delivered: 0 }
    }
    const lastStatusExpr = sql<string | null>`(SELECT ${webhookDeliveries.status} FROM ${webhookDeliveries} WHERE ${webhookDeliveries.webhookId} = ${webhooks.id} ORDER BY ${webhookDeliveries.createdAt} DESC LIMIT 1)`
    const base = db
      .select({
        total: count(),
        enabled: sql<number>`coalesce(sum(CASE WHEN ${webhooks.enabled} = 1 THEN 1 ELSE 0 END), 0)`,
        failed: sql<number>`coalesce(sum(CASE WHEN ${lastStatusExpr} = 'failed' THEN 1 ELSE 0 END), 0)`,
        pending: sql<number>`coalesce(sum(CASE WHEN ${lastStatusExpr} = 'pending' THEN 1 ELSE 0 END), 0)`,
        delivered: sql<number>`coalesce(sum(CASE WHEN ${lastStatusExpr} = 'delivered' THEN 1 ELSE 0 END), 0)`,
      })
      .from(webhooks) as unknown as {
      where?: (cond: unknown) => unknown
      all?: () => Promise<Array<Partial<WebhookStatusSummary> & { value?: number }>>
    } & PromiseLike<Array<Partial<WebhookStatusSummary> & { value?: number }>>

    let source: typeof base
    if (tenantId && typeof base.where === 'function') {
      source = base.where(eq(webhooks.tenantId, resolveTenantScope(tenantId))) as unknown as typeof base
    } else {
      source = base
    }
    const rows = await fetchSummaryRows(source)
    const row = rows[0]
    return {
      total: summaryCount(row?.total ?? row?.value),
      enabled: summaryCount(row?.enabled),
      failed: summaryCount(row?.failed),
      pending: summaryCount(row?.pending),
      delivered: summaryCount(row?.delivered),
    }
  },

  async findById(db: Database, id: string, tenantId?: string): Promise<WebhookRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select()
      .from(webhooks)
      .where(and(eq(webhooks.id, id), eq(webhooks.tenantId, tenantScope)))
      .limit(1)
      .all()
    return rows[0]
  },

  async create(db: Database, data: WebhookInsert): Promise<WebhookRow> {
    const rows = await db.insert(webhooks).values(data).returning()
    // oxlint-disable-next-line lint/style/noNonNullAssertion: Drizzle insert().returning() always returns at least one row
    return rows[0]!
  },

  async update(
    db: Database,
    id: string,
    data: Partial<Omit<WebhookInsert, 'id'>>,
    tenantId?: string
  ): Promise<WebhookRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .update(webhooks)
      .set(data)
      .where(and(eq(webhooks.id, id), eq(webhooks.tenantId, tenantScope)))
      .returning()
    return rows[0]
  },

  async deleteById(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .delete(webhooks)
      .where(and(eq(webhooks.id, id), eq(webhooks.tenantId, tenantScope)))
      .returning({ id: webhooks.id })
    return rows.length > 0
  },

  async findDeliveries(
    db: Database,
    webhookId: string,
    options?: { limit?: number; offset?: number; tenantId?: string }
  ): Promise<WebhookDeliveryRow[]> {
    const limit = Math.min(100, Math.max(1, options?.limit ?? 50))
    const offset = Math.max(0, Math.floor(options?.offset ?? 0) || 0)

    if (options?.tenantId) {
      const tenantScope = resolveTenantScope(options.tenantId)
      const rows = await db
        .select({ delivery: webhookDeliveries })
        .from(webhookDeliveries)
        .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
        .where(and(eq(webhookDeliveries.webhookId, webhookId), eq(webhooks.tenantId, tenantScope)))
        .orderBy(desc(webhookDeliveries.createdAt))
        .limit(limit)
        .offset(offset)
        .all()
      return rows.map((r) => r.delivery)
    }
    return db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, webhookId))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(limit)
      .offset(offset)
      .all()
  },

  /**
   * Land a terminal `failed` row for a delivery that was refused BEFORE any
   * outbound POST, so a validation drop is never an invisible drop.
   *
   * Returns false (without writing) when the (eventId, webhookId) row is already
   * owned by a worker or already records success:
   * - 'delivered' is a proven outcome; overwriting it with a refusal would
   *   destroy the only true record of the delivery.
   * - 'in_flight' is under another attempt's lease, which will write its own
   *   terminal result.
   * In both cases a row exists, which is the invariant this method exists to
   * guarantee.
   */
  async recordRefusedDelivery(
    db: Database,
    input: {
      webhookId: string
      eventId: string
      eventType: string
      payload: Record<string, unknown>
      reason: string
      attempts?: number
    }
  ): Promise<boolean> {
    const now = new Date().toISOString()
    const terminal = {
      eventType: input.eventType,
      payload: input.payload,
      status: 'failed',
      attempts: Math.max(1, Math.trunc(input.attempts ?? 1) || 1),
      lastAttemptAt: now,
      nextRetryAt: null,
      responseStatus: null,
      responseBody: input.reason.slice(0, WEBHOOK_REFUSAL_REASON_MAX_CHARS),
    }

    const existing = await db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.eventId, input.eventId),
          eq(webhookDeliveries.webhookId, input.webhookId)
        )
      )
      .limit(1)
      .all()
    const row = existing[0]

    if (row) {
      if (row.status === 'delivered' || row.status === 'in_flight') return false
      // CAS on the status we read, so a concurrent terminal write is not clobbered.
      const result = await db
        .update(webhookDeliveries)
        .set(terminal)
        .where(and(eq(webhookDeliveries.id, row.id), eq(webhookDeliveries.status, row.status)))
      return result.meta.changes > 0
    }

    try {
      await db.insert(webhookDeliveries).values({
        id: crypto.randomUUID(),
        webhookId: input.webhookId,
        eventId: input.eventId,
        createdAt: now,
        ...terminal,
      })
      return true
    } catch (err) {
      if (!isUniqueConstraintViolation(err)) throw err
      return false
    }
  },

  /**
   * R5 P2 #37 (MAIN parity): bounded retention prune of the deliveries
   * ledger. Only 'delivered' rows strictly older than a NEWER row of the
   * same status for the same webhook are eligible, so the latest row per
   * webhook always survives (dashboard failed-count derivation). System
   * sweeps only — no tenant-facing caller passes prune options.
   */
  /**
   * PE-259: flip lease-expired `in_flight` rows to `failed`. A terminal
   * in-flight defer dead-letters + acks its own message, but the claim
   * holder may have died mid-POST — its row then stays `in_flight`
   * forever (prune only deletes `delivered`), blocks nothing, and is
   * invisible as owed work. Lease max is 120s timeout + 30s grace;
   * callers pass a cutoff well past that. Bounded select-then-update.
   */
  async expireStaleInFlightDeliveries(db: Database, leaseMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - leaseMs).toISOString()
    const stale = await db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.status, 'in_flight'),
          sql`${webhookDeliveries.lastAttemptAt} < ${cutoff}`
        )
      )
      .limit(1000)
    if (stale.length === 0) return 0
    const updated = await db
      .update(webhookDeliveries)
      .set({
        status: 'failed',
        responseBody: 'in-flight lease expired before a terminal record was written',
      })
      .where(
        and(
          inArray(
            webhookDeliveries.id,
            stale.map((r) => r.id)
          ),
          eq(webhookDeliveries.status, 'in_flight')
        )
      )
      .returning({ id: webhookDeliveries.id })
    return updated.length
  },

  async pruneDeliveries(
    db: Database,
    opts: { olderThanDays?: number; limit?: number; tenantId?: string } = {}
  ): Promise<number> {
    if (typeof (db as unknown as { delete?: unknown }).delete !== 'function') return 0
    const days = clampCount(opts.olderThanDays, WEBHOOK_DELIVERY_RETENTION_DAYS, 365)
    const limit = clampCount(opts.limit, 500, WEBHOOK_DELIVERY_PRUNE_MAX_ROWS)
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
    try {
      // `newer.<col>` is alias-qualified from the schema so a rename cannot
      // leave this predicate silently matching nothing.
      const newerWebhookId = sql.raw(`newer.${webhookDeliveries.webhookId.name}`)
      const newerCreatedAt = sql.raw(`newer.${webhookDeliveries.createdAt.name}`)
      const newerId = sql.raw(`newer.${webhookDeliveries.id.name}`)
      const newerStatus = sql.raw(`newer.${webhookDeliveries.status.name}`)
      const conditions = [
        inArray(webhookDeliveries.status, [...WEBHOOK_DELIVERY_PRUNABLE_STATUSES]),
        lte(webhookDeliveries.createdAt, cutoff),
        sql`EXISTS (
          SELECT 1 FROM ${webhookDeliveries} AS newer
          WHERE ${newerWebhookId} = ${webhookDeliveries.webhookId}
            AND ${newerStatus} = ${webhookDeliveries.status}
            AND (${newerCreatedAt} > ${webhookDeliveries.createdAt}
              OR (${newerCreatedAt} = ${webhookDeliveries.createdAt} AND ${newerId} > ${webhookDeliveries.id}))
        )`,
        ...(opts.tenantId !== undefined
          ? [
              sql`EXISTS (SELECT 1 FROM ${webhooks} WHERE ${webhooks.id} = ${webhookDeliveries.webhookId} AND ${webhooks.tenantId} = ${opts.tenantId})`,
            ]
          : []),
      ]
      const staleRows = db
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(and(...conditions))
        .orderBy(asc(webhookDeliveries.createdAt))
        .limit(limit)
      const deleted = (await db
        .delete(webhookDeliveries)
        .where(inArray(webhookDeliveries.id, staleRows))
        .returning({ id: webhookDeliveries.id })) as Array<{ id: string }>
      const pruned = Array.isArray(deleted) ? deleted.length : 0
      if (pruned > 0) {
        logger.info('webhook_delivery_pruned', {
          pruned,
          tenantId: opts.tenantId ?? 'all',
          olderThanDays: days,
        })
      }
      return pruned
    } catch (err) {
      logger.warn('webhook_delivery_prune_failed', {
        tenantId: opts.tenantId ?? 'all',
        error: err instanceof Error ? err.message : String(err),
      })
      // Round-8 Defect 2 (third site): was `return 0`, which made a D1 outage
      // indistinguishable from "nothing left to prune". `drainRetentionPrune`
      // treats an all-zero pass as converged, so a deliveries-only failure used
      // to log cron_sweep_ok while every row survived. Same tagged-error
      // contract as outboxRepository.pruneSent / pruneFailedDeadDeliveries; a
      // genuine zero-row result still returns the number 0 above.
      throw retentionPruneError('webhook_deliveries', err)
    }
  },

  async createDelivery(db: Database, data: WebhookDeliveryInsert): Promise<WebhookDeliveryRow> {
    const rows = await db.insert(webhookDeliveries).values(data).returning()
    // oxlint-disable-next-line lint/style/noNonNullAssertion: Drizzle insert().returning() always returns at least one row
    return rows[0]!
  },

  async updateDelivery(
    db: Database,
    id: string,
    data: Partial<Omit<WebhookDeliveryInsert, 'id'>>,
    webhookId?: string
  ): Promise<WebhookDeliveryRow | undefined> {
    const conds = [eq(webhookDeliveries.id, id)]
    if (webhookId) conds.push(eq(webhookDeliveries.webhookId, webhookId))
    const rows = await db
      .update(webhookDeliveries)
      .set(data)
      .where(and(...conds))
      .returning()
    return rows[0]
  },
}
