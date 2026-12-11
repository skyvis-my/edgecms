import { count, eq, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { collections, entries } from '@/database/schema'
import type { Env } from '@/env'
import { assetsRepository, type AssetUsageSummary } from '@/assets/assets.repository'
import { sweepScheduleIntents, type ScheduleSweepResult } from '@/scheduling/schedule-intents.repository'
import { webhooksRepository, type WebhookStatusSummary } from '@/webhooks/webhooks.repository'


export const systemService = {
  async getStats(db: Database, tenantId?: string) {
    // Single conditional aggregation (MAIN parity): total + published in ONE
    // entries scan instead of two count(*) passes (the tenant variant paid
    // the correlated EXISTS probe twice).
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

  async sweepSchedules(
    db: Database,
    env: Env,
    opts: { tenantScope?: string } = {}
  ): Promise<ScheduleSweepResult> {
    return sweepScheduleIntents(db, env, { limit: 50, tenantScope: opts.tenantScope })
  },

  async getDashboardSummary(
    db: Database,
    tenantId?: string,
    kv?: KVNamespace
  ): Promise<{
    stats: { collections: number; entries: number; publishedEntries: number }
    webhooks: WebhookStatusSummary
    assets: AssetUsageSummary
  }> {
    // KV-cached 60s: the admin dashboard polls this every minute per open
    // tab, and each uncached poll pays full-table aggregates. Key = verbatim
    // scope (undefined super-admin gets its own 'all-tenants' key). Fail-open.
    const cacheKey = `dashboard:${tenantId === undefined ? 'all-tenants' : tenantId || 'global'}`
    if (kv) {
      try {
        const hit = await kv.get(cacheKey, 'json')
        if (hit) return hit as Awaited<ReturnType<typeof systemService.getDashboardSummary>>
      } catch {
      }
    }
    const summarizeWebhooks =
      typeof (webhooksRepository as { summarizeByTenant?: unknown }).summarizeByTenant === 'function'
        ? webhooksRepository.summarizeByTenant(db, tenantId)
        : webhooksRepository.countByTenant(db, tenantId).then((total) => ({
            total,
            enabled: 0,
            failed: 0,
            pending: 0,
            delivered: 0,
          }))

    const [stats, webhooks, assetUsage] = await Promise.all([
      this.getStats(db, tenantId),
      summarizeWebhooks,
      // summarizeUsage is single-tenant shaped and fail-closed in the
      // repository: the all-tenants super-admin view maps to 'global'.
      assetsRepository.summarizeUsage(db, tenantId || 'global'),
    ])
    const result = { stats, webhooks, assets: assetUsage }
    if (kv) {
      try {
        await kv.put(cacheKey, JSON.stringify(result), { expirationTtl: 60 })
      } catch {
      }
    }
    return result
  },
}
