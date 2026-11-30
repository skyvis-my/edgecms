import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

type CollectionInfo = {
  id: string
  slug: string
  singleton: boolean
  defaultLocale: string
}

/**
 * Cloudflare allows 1,000 subrequests per request. Warming one collection costs a KV get plus,
 * on a miss, D1 reads and KV puts — roughly five — so a single pass must stay in the low hundreds
 * or it can never complete. The pre-existing caps were per-tenant (100 tenants) and per-collection
 * list (`.limit(100)`), which left the aggregate per invocation unbounded.
 */
export const PUBLIC_WARM_COLLECTION_BUDGET = 150

/** Mutable across calls: one budget threaded through every tenant of an invocation. */
export type WarmCacheBudget = { remaining: number }

export function createWarmCacheBudget(total: number = PUBLIC_WARM_COLLECTION_BUDGET): WarmCacheBudget {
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

  // Chunked parallel warming (concurrency 5) — avoids serial per-collection latency
  // while bounding simultaneous D1/KV pressure.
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

  logger.info('cache_warming_complete', {
    warmed,
    failed,
    shed,
    total: collections.length,
  })
  return { warmed, failed, shed }
}
