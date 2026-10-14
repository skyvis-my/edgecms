import { count, eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { collections, entries } from '@/database/schema'
import type { Env } from '@/env'
import { assetsRepository, type AssetUsageSummary } from '@/assets/assets.repository'
import { sweepScheduleIntents, type ScheduleSweepResult } from '@/scheduling/schedule-intents.repository'
import { webhooksRepository } from '@/webhooks/webhooks.repository'

export const systemService = {
  async getStats(db: Database) {
    const [collectionCount, entryCount, publishedCount] = await Promise.all([
      db.select({ count: count() }).from(collections).then((r) => r[0]?.count ?? 0),
      db.select({ count: count() }).from(entries).then((r) => r[0]?.count ?? 0),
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
   */
  async sweepSchedules(db: Database, env: Env): Promise<ScheduleSweepResult> {
    return sweepScheduleIntents(db, env, { limit: 50 })
  },

  /**
   * Dashboard composite: stats + webhook count + asset usage in ONE
   * authenticated request (3 parallel D1 queries, 1 auth tax) instead of
   * one round-trip per widget.
   */
  async getDashboardSummary(
    db: Database,
    tenantId?: string
  ): Promise<{
    stats: { collections: number; entries: number; publishedEntries: number }
    webhooks: { total: number }
    assets: AssetUsageSummary
  }> {
    const [stats, webhookTotal, assetUsage] = await Promise.all([
      this.getStats(db),
      webhooksRepository.countByTenant(db, tenantId),
      assetsRepository.summarizeUsage(db, tenantId),
    ])
    return { stats, webhooks: { total: webhookTotal }, assets: assetUsage }
  },
}
