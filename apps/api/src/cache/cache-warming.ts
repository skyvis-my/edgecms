import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

type CollectionInfo = {
  id: string
  slug: string
  singleton: boolean
  defaultLocale: string
}

export const PUBLIC_WARM_COLLECTION_BUDGET = 150

/** Mutable across calls: one budget threaded through every tenant of an invocation. */
export type WarmCacheBudget = { remaining: number }

export function createWarmCacheBudget(
  total: number = PUBLIC_WARM_COLLECTION_BUDGET
): WarmCacheBudget {
  return { remaining: total }
}

type WarmCacheParams = {
  db: Database
  kv: KVNamespace
  getCollections: (db: Database) => Promise<CollectionInfo[]>
  getCollectionList: (params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
    page: number
    perPage: number
  }) => Promise<unknown>
  getSingletonEntry: (params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
  }) => Promise<unknown>
  budget?: WarmCacheBudget
}

type WarmCacheResult = { warmed: number; failed: number; shed: number }

export async function warmPublicCache(params: WarmCacheParams): Promise<WarmCacheResult> {
  const { db, kv, getCollections, getCollectionList, getSingletonEntry } = params
  const budget = params.budget ?? createWarmCacheBudget()

  const collections = await getCollections(db)
  // R31 P2 (KV-01): one bounded budget per invocation (MAIN transplant) —
  // unbounded warming could never complete on a large tenant.
  const allowance = Math.max(0, Math.min(collections.length, budget.remaining))
  const runnable = collections.slice(0, allowance)
  const shed = collections.length - runnable.length
  budget.remaining -= allowance
  let warmed = 0
  let failed = 0

  if (shed > 0) {
    incrementMetric('cache_warm_budget_exhausted_total', { surface: 'public' })
    logger.warn('cache_warm_budget_exhausted', {
      attempted: collections.length,
      warmed: allowance,
      shed,
      budgetRemaining: budget.remaining,
    })
  }

  const CHUNK = 5
  for (let i = 0; i < runnable.length; i += CHUNK) {
    const chunk = runnable.slice(i, i + CHUNK)
    const results = await Promise.allSettled(
      chunk.map((collection) =>
        collection.singleton
          ? getSingletonEntry({
              db,
              kv,
              collectionSlug: collection.slug,
              locale: collection.defaultLocale,
            })
          : getCollectionList({
              db,
              kv,
              collectionSlug: collection.slug,
              locale: collection.defaultLocale,
              page: 1,
              perPage: 20,
            })
      )
    )
    results.forEach((result, idx) => {
      if (result.status === 'fulfilled') {
        warmed++
      } else {
        failed++
        logger.warn('cache_warm_failed', {
          collection: chunk[idx]?.slug,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        })
      }
    })
  }

  logger.info('cache_warming_complete', { warmed, failed, shed, total: collections.length })
  return { warmed, failed, shed }
}
