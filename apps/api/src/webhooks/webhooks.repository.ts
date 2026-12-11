import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookDeliveries, webhooks } from '@/database/schema/webhooks.schema'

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
