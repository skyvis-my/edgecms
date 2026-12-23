import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { assets, assetVariants, collections } from '@/database/schema'
import { r2GcRepository } from '@/assets/r2-gc.repository'
import { assetsRepository } from '@/assets/assets.repository'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { invalidateByTags } from '@/cache/invalidation.service'
import { logger } from '@/observability/logger'

const PAGE_SIZE = 100
const PURGE_CHUNK = 25

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * R7 P1 (MAIN tenant-reclamation parity): tenant DELETE previously
 * reclaimed nothing — asset rows stayed live (deleted_at NULL) forever
 * and their immutable edge copies served for a year. Asset rows outlive
 * the tenant row (no FK cascade), so this runs after the row delete:
 * enqueue every live original+variant key into the R2 GC outbox,
 * soft-delete the rows so gcSoftDeleted reclaims them on its cutoff, and
 * purge the asset/collection edge tags. Best-effort per leg; never throws.
 */
export async function reclaimDeletedTenantAssets(
  db: Database,
  env: Partial<Env> | undefined,
  tenant: { id: string }
): Promise<{ assets: number; keysEnqueued: number; tagsPurged: number }> {
  let assetCount = 0
  let keysEnqueued = 0
  let tagsPurged = 0
  const assetTags: string[] = []

  try {
    // R9 P1-13 (MAIN parity): pages re-read offset 0 because each page is
    // soft-deleted below — enqueue-only left rows live, the sweep's
    // live-row guard cancelled every intent, and the objects stayed
    // billed forever. softDeleteByIds moves rows into deleted_at state
    // where gcSoftDeleted (cron) reclaims them through the outbox.
    for (let page = 0; page < 100; page++) {
      const rows = await db
        .select({ id: assets.id, originalKey: assets.originalKey })
        .from(assets)
        .where(and(eq(assets.tenantId, tenant.id), isNull(assets.deletedAt)))
        .limit(PAGE_SIZE)
        .offset(0)
      if (rows.length === 0) break

      const keys: string[] = []
      for (const row of rows) {
        assetCount++
        if (row.originalKey) keys.push(row.originalKey)
        assetTags.push(`t:${tenant.id}:a:${row.id}`)
      }
      const variantRows = await db
        .select({ objectKey: assetVariants.objectKey })
        .from(assetVariants)
        .where(
          inArray(
            assetVariants.assetId,
            rows.map((r) => r.id)
          )
        )
      for (const variant of variantRows) keys.push(variant.objectKey)

      if (keys.length > 0) {
        for (const chunk of chunks(keys, PAGE_SIZE)) {
          const ok = await r2GcRepository.enqueueKeys(db, tenant.id, chunk).catch(() => false)
          if (ok) keysEnqueued += chunk.length
        }
      }
      // Soft-delete AFTER enqueue so the sweep's live-row guard no longer
      // cancels these intents; gcSoftDeleted reclaims via its own enqueue.
      const deletedIds = await assetsRepository
        .softDeleteByIds(db, rows.map((r) => r.id), tenant.id)
        .catch(() => [] as string[])
      if (deletedIds.length === 0) {
        logger.warn('tenant_delete_asset_soft_delete_failed', {
          tenantId: tenant.id,
          attempted: rows.length,
          detail: 'asset rows stay live with no GC reclaim path; check scoped D1 writes',
        })
        break
      }
      if (page === 99 && rows.length >= PAGE_SIZE) {
        logger.warn('tenant_delete_asset_soft_delete_truncated', {
          tenantId: tenant.id,
          detail: '100-page bound reached; remaining live rows keep no reclaim path',
        })
      }
    }
  } catch (err) {
    logger.warn('tenant_delete_gc_enqueue_failed', {
      tenantId: tenant.id,
      error: errorMessage(err),
    })
  }

  if (!env) return { assets: assetCount, keysEnqueued, tagsPurged }

  try {
    const collectionRows = await db
      .select({ id: collections.id, slug: collections.slug })
      .from(collections)
      .where(eq(collections.tenantId, tenant.id))
    const collectionTags = collectionRows.flatMap((row) =>
      // R14 P1-20: id tags only — slug tags are shared across tenants.
      [row.id ? `collection:${row.id}` : null].filter(
        (tag): tag is string => tag !== null
      )
    )
    for (const chunk of chunks([...assetTags, ...collectionTags], PURGE_CHUNK)) {
      const result = await cdnPurgeService.purgeCloudflareCacheTags(env, chunk).catch(() => null)
      if (result?.success) tagsPurged += chunk.length
    }
    const mirrorTags = collectionRows.flatMap((row) => (row.id ? [`collection:${row.id}`] : []))
    if (env.CACHE && mirrorTags.length > 0) {
      await invalidateByTags(db, env.CACHE, mirrorTags).catch((err) => {
        logger.warn('tenant_delete_kv_invalidate_failed', {
          tenantId: tenant.id,
          error: errorMessage(err),
        })
        return null
      })
    }
  } catch (err) {
    logger.warn('tenant_delete_edge_purge_failed', {
      tenantId: tenant.id,
      error: errorMessage(err),
    })
  }

  return { assets: assetCount, keysEnqueued, tagsPurged }
}
