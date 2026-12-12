import { count, eq, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { collections, entries } from '@/database/schema'
import type { Env } from '@/env'
import { assetsRepository, type AssetUsageSummary } from '@/assets/assets.repository'
import { sweepScheduleIntents, type ScheduleSweepResult } from '@/scheduling/schedule-intents.repository'
import {
  webhooksRepository,
  WEBHOOK_SCOPE_ALL_TENANTS,
  type WebhookStatusSummary,
  type WebhookTenantScope,
} from '@/webhooks/webhooks.repository'

export type { WebhookStatusSummary }

function prepareStats(db: Database, scoped: boolean) {
  // Start with the tenant's collection IDs, then seek the covering
  // (collectionId, status, createdAt) index. Legacy entries may still
  // have a NULL tenant_id. Only undefined means a verified all-tenant read.
  const owner = scoped ? eq(collections.tenantId, sql.placeholder('tenantId')) : undefined
  const collectionCount = owner
    ? sql<number>`(SELECT count(*) FROM ${collections} WHERE ${owner})`
    : sql<number>`(SELECT count(*) FROM ${collections})`
  const query = db
    .select({
      collections: collectionCount,
      entries: count(),
      publishedEntries: sql<number>`COALESCE(SUM(CASE WHEN ${entries.status} = 'published' THEN 1 ELSE 0 END), 0)`,
    })
    .from(entries)
  return (owner
    ? query.where(sql`${entries.collectionId} IN (SELECT ${collections.id} FROM ${collections} WHERE ${owner})`)
    : query).prepare()
}

// Reuse the parameterized statement only. Every call binds its own scope
// and executes against the current database, even after a write.
const scopedPlans = new WeakMap<Database, ReturnType<typeof prepareStats>>()
const unscopedPlans = new WeakMap<Database, ReturnType<typeof prepareStats>>()

export const systemService = {
  async getStats(db: Database, tenantId?: string) {
    const plans = tenantId === undefined ? unscopedPlans : scopedPlans
    let plan = plans.get(db)
    if (!plan) {
      plan = prepareStats(db, tenantId !== undefined)
      plans.set(db, plan)
    }
    const row = await plan.get({ tenantId: tenantId || 'global' })
    return {
      collections: Number(row?.collections ?? 0),
      entries: Number(row?.entries ?? 0),
      publishedEntries: Number(row?.publishedEntries ?? 0),
    }
  },

  /**
   * Reconcile open schedule intents against the scheduler DO queue.
   * Drains lost notify/cancel calls (see sweepScheduleIntents).
   * Pass tenantScope to restrict the sweep to one tenant's intents;
   * omit only for super-admin / system-wide sweeps.
   */
  async sweepSchedules(
    db: Database,
    env: Env,
    opts: { tenantScope?: string } = {}
  ): Promise<ScheduleSweepResult> {
    return sweepScheduleIntents(db, env, { limit: 50, tenantScope: opts.tenantScope })
  },

  /**
   * Dashboard composite: stats + webhook status breakdown + asset usage in ONE
   * authenticated request (3 parallel D1 queries, 1 auth tax) instead of
   * one round-trip per widget.
   */
  async getDashboardSummary(
    db: Database,
    tenantId?: string,
    kv?: KVNamespace
  ): Promise<{
    stats: { collections: number; entries: number; publishedEntries: number }
    webhooks: WebhookStatusSummary
    assets: AssetUsageSummary
  }> {
    // Scope discriminator prevents a tenant named "all-tenants" from
    // colliding with the unscoped super-admin aggregate.
    const cacheKey = tenantId === undefined ? 'dashboard:v2:all' : `dashboard:v2:tenant:${tenantId || 'global'}`
    if (kv) {
      try {
        const hit = await kv.get(cacheKey, 'json')
        if (hit) return hit as Awaited<ReturnType<typeof systemService.getDashboardSummary>>
      } catch {
        // Cache read failure falls through to live computation.
      }
    }
    // `tenantId` here is the value produced by `resolveAdminTenantScope`
    // (system.controller.ts): a tenant id, the literal 'global' partition, or
    // `undefined` ONLY for a proven super-admin on the un-prefixed mount. The
    // webhook aggregates no longer accept `undefined` as "sum everything", so
    // that one branch is translated into the explicit selector here — the
    // privilege decision stays in the resolver, this is a vocabulary mapping.
    // A non-undefined but falsy value (e.g. '') has no proven super-admin
    // backing, so it widens to nothing: it fails closed to the 'global'
    // partition, which is also what the repositories do internally.
    const webhookScope: WebhookTenantScope =
      tenantId === undefined ? WEBHOOK_SCOPE_ALL_TENANTS : tenantId || 'global'

    const summarizeWebhooks =
      typeof (webhooksRepository as { summarizeByTenant?: unknown }).summarizeByTenant === 'function'
        ? webhooksRepository.summarizeByTenant(db, webhookScope)
        : webhooksRepository.countByTenant(db, webhookScope).then((total) => ({
            total,
            enabled: 0,
            failed: 0,
            pending: 0,
            delivered: 0,
          }))

    const [stats, webhooks, assetUsage] = await Promise.all([
      this.getStats(db, tenantId),
      summarizeWebhooks,
      // summarizeUsage is single-tenant shaped and now fail-closed in the
      // repository: the all-tenants super-admin view maps to the explicit
      // 'global' partition (same vocabulary mapping as webhookScope above).
      assetsRepository.summarizeUsage(db, tenantId || 'global'),
    ])
    const result = { stats, webhooks, assets: assetUsage }
    if (kv) {
      try {
        await kv.put(cacheKey, JSON.stringify(result), { expirationTtl: 60 })
      } catch {
        // Cache write failure is invisible to the caller.
      }
    }
    return result
  },
}
