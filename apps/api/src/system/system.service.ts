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
    const collectionQuery = db.select({ count: count() }).from(collections)
    const entryQuery = db.select({ count: count() }).from(entries)

    if (tenantId) {
      const tenantEntryExists = sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId})`
      const [collectionCount, entryCount, publishedCount] = await Promise.all([
        (typeof (collectionQuery as unknown as { where?: unknown }).where === 'function'
          ? collectionQuery.where(eq(collections.tenantId, tenantId))
          : collectionQuery
        ).then((r) => r[0]?.count ?? 0),
        (typeof (entryQuery as unknown as { where?: unknown }).where === 'function'
          ? entryQuery.where(tenantEntryExists)
          : entryQuery
        ).then((r) => r[0]?.count ?? 0),
        db
          .select({ count: count() })
          .from(entries)
          .where(and(eq(entries.status, 'published'), tenantEntryExists))
          .then((r) => r[0]?.count ?? 0),
      ])

      return {
        collections: collectionCount,
        entries: entryCount,
        publishedEntries: publishedCount,
      }
    }

    const [collectionCount, entryCount, publishedCount] = await Promise.all([
      collectionQuery.then((r) => r[0]?.count ?? 0),
      entryQuery.then((r) => r[0]?.count ?? 0),
      db
        .select({ count: count() })
        .from(entries)
        .where(eq(entries.status, 'published'))
        .then((r) => r[0]?.count ?? 0),
    ])

    return {
      collections: collectionCount,
      entries: entryCount,
      publishedEntries: publishedCount,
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
    tenantId?: string
  ): Promise<{
    stats: { collections: number; entries: number; publishedEntries: number }
    webhooks: WebhookStatusSummary
    assets: AssetUsageSummary
  }> {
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
      assetsRepository.summarizeUsage(db, tenantId),
    ])
    return { stats, webhooks, assets: assetUsage }
  },
}
