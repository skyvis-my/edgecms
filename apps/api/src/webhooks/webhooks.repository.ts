import { and, asc, count, desc, eq, inArray, lte, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookDeliveries, webhooks } from '@/database/schema/webhooks.schema'
import { logger } from '@/observability/logger'

/** Row type inferred from the webhooks table. */
export type WebhookRow = typeof webhooks.$inferSelect

/** Insert type inferred from the webhooks table. */
export type WebhookInsert = typeof webhooks.$inferInsert

/** Row type inferred from the webhook_deliveries table. */
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect

/** Insert type inferred from the webhook_deliveries table. */
export type WebhookDeliveryInsert = typeof webhookDeliveries.$inferInsert

/** Summary of webhook counts and latest delivery status breakdown. */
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

/**
 * Drizzle's SQLite dialect only emits `LIMIT` when the value is a number `>= 0`
 * and `OFFSET` only when it is truthy, so NaN or a negative number silently
 * removes the clause and makes the read unbounded. Math.min/Math.max cannot fix
 * that (`Math.max(1, NaN)` is NaN), so the value is validated and floored first
 * — the same order as entries.repository.ts `safePerPage`.
 */
function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  const requested = Number.isFinite(value) ? Math.floor(value as number) : fallback
  return Math.min(max, Math.max(1, requested))
}

function clampOffset(value: number | undefined): number {
  const requested = Number.isFinite(value) ? Math.floor(value as number) : 0
  // Above MAX_SAFE_INTEGER the floored value is no longer an exact integer and
  // SQLite rejects it as an OFFSET the same way it rejects `limit 2.9`.
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, requested))
}

/**
 * How long a terminal, reconciled `webhook_deliveries` row is kept.
 *
 * This table had NO retention path at all: it is the highest-volume webhook
 * ledger (one row per event x subscription, each carrying the event payload and
 * the captured response body) while `webhook_outbox`, `dead_deliveries` and the
 * R2 GC ledger all prune themselves. 30 days matches the retention already
 * assumed by `outboxRepository.pruneSent` / `pruneFailedDeadDeliveries`
 * defaults, so one cron budget covers the whole feature.
 *
 * CHANGE HERE, not in an env var: the repo has no precedent for a
 * per-table retention knob, and a missing/invalid env value would silently mean
 * "prune everything".
 */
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

/**
 * Data access layer for the webhooks and webhook_deliveries tables.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const webhooksRepository = {
  /** List all webhooks ordered by creation date (newest first). */
  async findAll(db: Database, tenantId?: string, options: { limit?: number } = {}): Promise<WebhookRow[]> {
    const tenantScope = resolveTenantScope(tenantId)
    const limit = clampPositiveInt(options.limit, 100, 100)
    return db
      .select()
      .from(webhooks)
      .where(eq(webhooks.tenantId, tenantScope))
      .orderBy(desc(webhooks.createdAt))
      .limit(limit)
      .all()
  },

  /** Count webhooks, optionally scoped to a tenant (dashboard composite). */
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

  /**
   * Summarize webhook counts and latest delivery status breakdown, optionally
   * scoped to a tenant (dashboard composite).
   */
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

    let rows: Array<Partial<WebhookStatusSummary> & { value?: number }>
    if (tenantId && typeof base.where === 'function') {
      const scoped = base.where(eq(webhooks.tenantId, resolveTenantScope(tenantId))) as unknown as {
        all?: () => Promise<Array<Partial<WebhookStatusSummary> & { value?: number }>>
      } & PromiseLike<Array<Partial<WebhookStatusSummary> & { value?: number }>>
      rows = typeof scoped.all === 'function' ? await scoped.all() : await scoped
    } else if (typeof base.all === 'function') {
      rows = await base.all()
    } else {
      rows = await base
    }
    const row = rows[0]
    const total = Number(row?.total ?? row?.value ?? 0)
    return {
      total: Number.isFinite(total) ? total : 0,
      enabled: Number(row?.enabled ?? 0) || 0,
      failed: Number(row?.failed ?? 0) || 0,
      pending: Number(row?.pending ?? 0) || 0,
      delivered: Number(row?.delivered ?? 0) || 0,
    }
  },

  /** Find a single webhook by its primary key. */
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

  /** Insert a new webhook row. */
  async create(db: Database, data: WebhookInsert): Promise<WebhookRow> {
    const rows = await db.insert(webhooks).values(data).returning()
    // oxlint-disable-next-line lint/style/noNonNullAssertion: Drizzle insert().returning() always returns at least one row
    return rows[0]!
  },

  /** Update an existing webhook by ID. Returns the updated row or undefined if not found. */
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

  /** Delete a webhook by ID. Returns true if a row was deleted. */
  async deleteById(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .delete(webhooks)
      .where(and(eq(webhooks.id, id), eq(webhooks.tenantId, tenantScope)))
      .returning({ id: webhooks.id })
    return rows.length > 0
  },

  /**
   * Find delivery logs for a webhook with pagination.
   * Returns deliveries ordered by creation date (newest first).
   */
  async findDeliveries(
    db: Database,
    webhookId: string,
    options?: { limit?: number; offset?: number; tenantId?: string }
  ): Promise<WebhookDeliveryRow[]> {
    const limit = clampPositiveInt(options?.limit, 50, 100)
    const offset = clampOffset(options?.offset)

    // Tenant scoping: deliveries join webhooks to enforce tenant ownership when provided.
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
   * Bounded pruning of terminal, reconciled `webhook_deliveries` rows older
   * than `olderThanDays` (default WEBHOOK_DELIVERY_RETENTION_DAYS).
   *
   * Safety rules, in order of how much they cost to get wrong:
   * - ONLY `WEBHOOK_DELIVERY_PRUNABLE_STATUSES` ('delivered') is eligible. A
   *   'pending' row has a retry timer, an 'in_flight' row is under a worker
   *   lease, and a 'failed' row is the only operator-visible proof of an
   *   unreconciled delivery (`summarizeByTenant` derives its failed count from
   *   the latest row per webhook). Deleting any of them deletes owed work.
   * - The NEWEST prunable row per webhook is always kept, so a webhook's status
   *   card keeps reporting after a sweep instead of going blank, and the ledger
   *   settles at a bounded trail instead of an empty one.
   * - Rows are selected by id first and deleted by `IN (ids)` with a clamped
   *   limit, so one call can never issue an unbounded DELETE.
   *
   * Tenant scoping is enforced through the parent webhook, because this table
   * has no tenant column: when `tenantId` is set, only rows whose webhook
   * belongs to that tenant are eligible. Omitting it is an EXPLICIT
   * cross-tenant system prune (the retention sweep's job), never a default a
   * tenant-facing caller may rely on.
   *
   * Best-effort: returns 0 on drivers that cannot serve the query.
   */
  async pruneDeliveries(
    db: Database,
    opts: { olderThanDays?: number; limit?: number; tenantId?: string } = {}
  ): Promise<number> {
    if (typeof (db as unknown as { delete?: unknown }).delete !== 'function') return 0
    const days = clampPositiveInt(opts.olderThanDays, WEBHOOK_DELIVERY_RETENTION_DAYS, 365)
    const limit = clampPositiveInt(opts.limit, 500, WEBHOOK_DELIVERY_PRUNE_MAX_ROWS)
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
      return 0
    }
  },

  /** Insert a new webhook delivery record. */
  async createDelivery(db: Database, data: WebhookDeliveryInsert): Promise<WebhookDeliveryRow> {
    const rows = await db.insert(webhookDeliveries).values(data).returning()
    // oxlint-disable-next-line lint/style/noNonNullAssertion: Drizzle insert().returning() always returns at least one row
    return rows[0]!
  },

  /** Update an existing delivery record by ID. Returns the updated row or undefined if not found. */
  async updateDelivery(
    db: Database,
    id: string,
    data: Partial<Omit<WebhookDeliveryInsert, 'id'>>,
    webhookId?: string
  ): Promise<WebhookDeliveryRow | undefined> {
    // Optional webhook scoping: only transition the delivery when it belongs to the webhook.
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
