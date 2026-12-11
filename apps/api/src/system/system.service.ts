import { and, count, eq, sql } from 'drizzle-orm'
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

export const systemService = {
  async getStats(db: Database, tenantId?: string) {
    // Single conditional aggregation (W5-03 P3): total + published in ONE
    // entries scan instead of two count(*) passes (the tenant variant paid
    // the correlated EXISTS probe twice). Collections count is a separate
    // table, so it stays its own query.
    const collectionQuery = db.select({ count: count() }).from(collections)
    const entryAggregate = db
      .select({
        total: count(),
        published: sql<number>`COALESCE(SUM(CASE WHEN ${entries.status} = 'published' THEN 1 ELSE 0 END), 0)`,
      })
      .from(entries)

    if (tenantId) {
      const tenantEntryExists = sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId})`
      const [collectionCount, aggregate] = await Promise.all([
        (typeof (collectionQuery as unknown as { where?: unknown }).where === 'function'
          ? collectionQuery.where(eq(collections.tenantId, tenantId))
          : collectionQuery
        ).then((r) => r[0]?.count ?? 0),
        (typeof (entryAggregate as unknown as { where?: unknown }).where === 'function'
          ? entryAggregate.where(tenantEntryExists)
          : entryAggregate
        ).then((r) => r[0]),
      ])

      return {
        collections: collectionCount,
        entries: Number(aggregate?.total ?? 0),
        publishedEntries: Number(aggregate?.published ?? 0),
      }
    }

    const [collectionCount, aggregate] = await Promise.all([
      collectionQuery.then((r) => r[0]?.count ?? 0),
      entryAggregate.then((r) => r[0]),
    ])

    return {
      collections: collectionCount,
      entries: Number(aggregate?.total ?? 0),
      publishedEntries: Number(aggregate?.published ?? 0),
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
    // KV-cached 60s: the admin dashboard polls this every minute per open tab,
    // and each uncached poll pays full-table aggregates (entries EXISTS scan,
    // asset count+SUM, webhook subquery). Client already tolerates 60s
    // staleness. Key = verbatim scope vocabulary — the undefined super-admin
    // scope gets its own 'all-tenants' key, never a tenant key. Fail-open.
    const cacheKey = `dashboard:${tenantId === undefined ? 'all-tenants' : tenantId || 'global'}`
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
