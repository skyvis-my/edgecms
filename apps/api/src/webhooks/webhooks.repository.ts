import { and, asc, count, desc, eq, inArray, lte, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookDeliveries, webhooks } from '@/database/schema/webhooks.schema'
import { logger } from '@/observability/logger'
import { clampCount } from '@/shared/utils/pagination'
import { isUniqueConstraintViolation, retentionPruneError } from './outbox.repository'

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
 * Reserved selector meaning "sum across every tenant on this instance".
 *
 * Tenant scoping in this table is always a tenant ID (`tenantCtx.tenant.id`, a
 * UUID, or the literal 'global' partition), never a slug, so this sentinel cannot
 * collide with a real scope value.
 */
export const WEBHOOK_SCOPE_ALL_TENANTS = 'all-tenants' as const

/**
 * The scope an aggregate read must be handed: the 'global' partition, ONE tenant
 * id, or the deliberate instance-wide sweep.
 *
 * This is a required argument, not `tenantId?: string`. The dual-mount model
 * (`src/routes/core-routes.ts` mounts controllers globally and under
 * `/api/tenants/:tenantSlug`) makes an omitted scope a routine accident rather
 * than a deliberate choice, and the old optional parameter read both the same
 * way. Callers must now say which aggregate they mean; `undefined` is a type
 * error and, defensively, still fails closed (see `resolveAggregateScope`).
 */
export type WebhookTenantScope = 'global' | typeof WEBHOOK_SCOPE_ALL_TENANTS | (string & {})

/**
 * Turn a stated scope into a predicate plan. Anything falsy or non-string falls
 * back to the 'global' PARTITION, never to the cross-tenant sum: only the exact
 * sentinel widens the read.
 */
function resolveAggregateScope(scope: WebhookTenantScope): {
  allTenants: boolean
  tenantId: string
} {
  const value = typeof scope === 'string' ? scope.trim() : ''
  if (value === WEBHOOK_SCOPE_ALL_TENANTS) return { allTenants: true, tenantId: 'global' }
  return { allTenants: false, tenantId: value || 'global' }
}

/**
 * Drizzle's SQLite dialect only emits `LIMIT` when the value is a number `>= 0`
 * and `OFFSET` only when it is truthy, so NaN or a negative number silently
 * removes the clause and makes the read unbounded. Math.min/Math.max cannot fix
 * that (`Math.max(1, NaN)` is NaN), so bounds go through the shared
 * `clampCount` (same order as entries.repository.ts `safePerPage`).
 */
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
 * How much of a refusal reason is stored in `response_body`.
 *
 * Matches the 2000-char budget already applied to dead-letter errors
 * (queue-consumer.ts), so one ledger row never carries an unbounded blob.
 */
export const WEBHOOK_REFUSAL_REASON_MAX_CHARS = 2000

/**
 * Per-tenant webhook registration ceiling.
 *
 * Every enabled subscription becomes one queue message PER EVENT, and the
 * delivery/subscription reads are windowed at 100 rows, so an uncapped count can
 * only grow cost and silent truncation — it cannot grow delivered events.
 * Rejecting at creation is honest; truncating at delivery is not.
 */
export const WEBHOOK_MAX_PER_TENANT = 100

/**
 * Maximum subscription rows scanned (and therefore deliveries fanned out) for a
 * single event. Same bound as `findAll`'s read clamp and the
 * `relations.repository.ts` fan-out slice, so one mutation can never turn into an
 * unbounded D1 read plus N queue sends inside one Worker invocation.
 */
export const WEBHOOK_FANOUT_CEILING = WEBHOOK_MAX_PER_TENANT

/**
 * Largest page `findDeliveries` will return. Exported so the controller's declared
 * query ceiling is the SAME number the repository applies — a schema advertising
 * 200 over a clamp of 100 silently truncates every request above 100.
 */
export const WEBHOOK_MAX_DELIVERIES_PAGE = 100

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
    const limit = clampCount(options.limit, 100, 100)
    return db
      .select()
      .from(webhooks)
      .where(eq(webhooks.tenantId, tenantScope))
      .orderBy(desc(webhooks.createdAt))
      .limit(limit)
      .all()
  },

  /**
   * Count webhooks for one stated scope (dashboard composite).
   *
   * Pass `WEBHOOK_SCOPE_ALL_TENANTS` for the instance-wide sum; passing a tenant
   * id counts that tenant only; passing nothing counts the 'global' partition.
   */
  async countByTenant(db: Database, scope: WebhookTenantScope): Promise<number> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return 0
    const { allTenants, tenantId } = resolveAggregateScope(scope)
    const base = db.select({ value: count() }).from(webhooks) as unknown as {
      where?: (cond: unknown) => unknown
      all?: () => Promise<Array<{ value: number }>>
    } & PromiseLike<Array<{ value: number }>>
    let rows: Array<{ value: number }>
    if (!allTenants && typeof base.where === 'function') {
      const scoped = base.where(eq(webhooks.tenantId, tenantId)) as unknown as {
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
   * Count ENABLED subscriptions for one tenant scope.
   *
   * Only read on the fan-out overflow path, so the truncation warning can report
   * how many subscribers were actually locked out instead of the floor implied by
   * the bounded scan window ("at least 1" is not an actionable number).
   */
  async countEnabledByTenant(db: Database, tenantId?: string): Promise<number> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select({ value: count() })
      .from(webhooks)
      .where(and(eq(webhooks.tenantId, tenantScope), eq(webhooks.enabled, true)))
      .all()
    const value = rows[0]?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  },

  /**
   * Summarize webhook counts and latest delivery status breakdown for ONE stated
   * scope (dashboard composite). Same contract as `countByTenant`: the
   * instance-wide breakdown requires `WEBHOOK_SCOPE_ALL_TENANTS`.
   */
  async summarizeByTenant(db: Database, scope: WebhookTenantScope): Promise<WebhookStatusSummary> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') {
      return { total: 0, enabled: 0, failed: 0, pending: 0, delivered: 0 }
    }
    const { allTenants, tenantId } = resolveAggregateScope(scope)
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
    if (!allTenants && typeof base.where === 'function') {
      const scoped = base.where(eq(webhooks.tenantId, tenantId)) as unknown as {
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
    const limit = clampCount(options?.limit, 50, WEBHOOK_MAX_DELIVERIES_PAGE)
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
   * It deliberately does NOT use the `WebhookTenantScope` selector the aggregate
   * reads above require: its only production callers are the cron retention
   * sweeps in `src/main.ts` (`drainRetentionPrune`, `retention_prune_light`),
   * which reach it through `relayOutbox(db, …, { prune })`, no tenant-facing
   * route passes `prune`, and the widened scope is both documented here and
   * logged on every sweep (`tenantId: opts.tenantId ?? 'all'`). A read that can
   * be widened by *forgetting* an argument is the defect; a delete that is
   * widened only by an opted-in system caller and says so in the log is not.
   *
   * Best-effort for SHAPE only: returns 0 on drivers that cannot serve the
   * query (the `delete` guard below), but a prune that ATTEMPTS the DELETE and
   * fails rejects with the tagged retention-prune error — an outage is never
   * reported as "nothing to prune". See `isRetentionPruneError`.
   */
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
   * True delivery count for one webhook under the SAME filter as
   * `findDeliveries`, so a paginated listing can report the whole trail instead
   * of its own page length.
   */
  async countDeliveries(
    db: Database,
    webhookId: string,
    options?: { tenantId?: string }
  ): Promise<number> {
    if (options?.tenantId) {
      const tenantScope = resolveTenantScope(options.tenantId)
      const rows = await db
        .select({ value: count() })
        .from(webhookDeliveries)
        .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
        .where(and(eq(webhookDeliveries.webhookId, webhookId), eq(webhooks.tenantId, tenantScope)))
        .all()
      return Number(rows[0]?.value ?? 0)
    }
    const rows = await db
      .select({ value: count() })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, webhookId))
      .all()
    return Number(rows[0]?.value ?? 0)
  },
}
