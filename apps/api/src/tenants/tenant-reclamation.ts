/**
 * Tenant-scoped reclamation after a tenant row is deleted.
 *
 * `tenantsService.deleteById` removes one row from `tenants`. Only three tables
 * have `ON DELETE CASCADE` against it (`tenant_users`, `tenant_resources` in
 * `drizzle/migrations/0007_giant_loa.sql`, and the RBAC seed in
 * `0021_add_rbac_tables.sql`). Everything else — collections, entries, assets,
 * webhooks, AI jobs, sync rows — keys on a bare `tenant_id` TEXT with no FK, so
 * it survives the delete, and the CDN/KV/R2 state derived from it survives too.
 *
 * This module reclaims the parts the repo already has machinery for, using the
 * same entry points the publish and collection-destroy paths use:
 *
 *  - `cdnPurgeService.purgeCloudflareCacheTags` — closes the stale-edge window.
 *    Origin reads are gated by `tenant.middleware.ts` (404 once the row is gone)
 *    but edge copies are served without ever reaching origin, so without a purge
 *    a deleted tenant keeps serving for `max-age` + `stale-while-revalidate=300`
 *    normally, and up to `stale-if-error=86400` (24h) on an origin error.
 *  - `invalidateByTags` — bumps the version counters the public read path
 *    composes its KV keys from, so any snapshot that does reach origin stops
 *    being addressable.
 *
 * What it deliberately does NOT do (no machinery reachable from this module):
 *
 *  - Delete the `{tenantId}:version:{collection}:{locale}` counters. Snapshot
 *    bodies self-expire (`kv.service.ts` clamps TTL to 60-3600s), but version
 *    counters are written with no TTL and `kvService` exposes no tenant-scoped
 *    removal — only `deleteSnapshot(kv, key)` against a caller-built key, and the
 *    key grammar (`versionKey`) is module-private. Inventing it here would rot
 *    the day the grammar changes, so the residue is logged instead
 *    (`tenant_delete_kv_counters_orphaned`).
 *  - Delete R2 objects. Asset rows for a deleted tenant keep `deleted_at NULL`,
 *    so `assets.service.ts gcSoftDeleted` never selects them and no
 *    `r2_gc_outbox` row is ever written. Logged as
 *    `tenant_delete_orphaned_assets` with the count and the R2 prefix.
 *
 * Every step is guarded on its own and none of them may throw: the tenant row is
 * already gone, so a failed purge is an operator signal — not a reason to 500 a
 * delete that succeeded, and never a reason to skip the step that follows it.
 */

import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { assetsRepository } from '@/assets/assets.repository'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { invalidateByTags } from '@/cache/invalidation.service'
import { collectionsRepository } from '@/collections/collections.repository'
import { buildAssetCacheTags } from '@/public/asset-cache-tags'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'

/**
 * `collectionsRepository.findAll` ends in `.limit(100)` and
 * `assetsRepository.findAll` clamps its limit to 100, so both reads are capped
 * by the repositories themselves. These constants name the cap so truncation is
 * reported instead of silently under-counting.
 */
export const TENANT_DELETE_COLLECTION_CAP = 100
export const TENANT_DELETE_ASSET_HANDLE_CAP = 100

/** Tenant fields the teardown needs; the row must be read before it is deleted. */
export interface ReclamationTenant {
  id: string
  slug: string
  localeCatalog?: string[]
}

export interface TenantReclamationScope {
  /** `collection:{id}` — the tag grammar `cache_tags` mirror rows are written with. */
  mirrorTags: string[]
  /** mirror tags + `collection:{slug}` + `asset:{id}` — what the edge actually carries. */
  purgeTags: string[]
  collectionsRead: number
  collectionsTruncated: boolean
  assetHandlesRead: number
  /** Proven by the limit+1 sentinel read (not inferred from counts). */
  assetsTruncated: boolean
  assetCount: number
  assetBytes: number
  /** Upper bound of `{tenantId}:version:{collection}:{locale}` keys for this tenant. */
  versionKeys: number
}

export type CdnPurgeStatus =
  | 'purged'
  | 'partial'
  | 'failed'
  | 'skipped'
  | 'noop'
  | 'error'
  | 'not_attempted'

export interface TenantReclamationOutcome {
  cdnPurge: CdnPurgeStatus
  /** True when `invalidateByTags` completed (0 keys bumped is still "ran"). */
  kvInvalidated: boolean
  invalidatedKeys: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Read everything the teardown needs while the tenant still exists.
 *
 * Today the dependent rows outlive the tenant (no FK), but a later migration
 * that adds cascades would take the tag grammar with it — the same reason
 * `collectionsService.deleteById` reads the collection row first. Each read is
 * guarded separately so one failing index cannot blind the whole teardown.
 */
export async function collectTenantReclamationScope(
  db: Database,
  tenant: ReclamationTenant
): Promise<TenantReclamationScope> {
  const scope: TenantReclamationScope = {
    mirrorTags: [],
    purgeTags: [],
    collectionsRead: 0,
    collectionsTruncated: false,
    assetHandlesRead: 0,
    assetsTruncated: false,
    assetCount: 0,
    assetBytes: 0,
    versionKeys: 0,
  }
  const purgeTags = new Set<string>()

  try {
    const rows = await collectionsRepository.findAll(db, tenant.id)
    scope.collectionsRead = rows.length
    scope.collectionsTruncated = rows.length >= TENANT_DELETE_COLLECTION_CAP
    for (const row of rows) {
      // `invalidateByTags` resolves snapshot keys out of `cache_tags`, whose tags
      // come from `snapshotService.generateCacheTags` (`collection:{id}`);
      // `collection:{slug}` is only ever a response Cache-Tag, so it is
      // purge-only — the split `destroyCollectionCache` uses.
      if (row.id) {
        scope.mirrorTags.push(`collection:${row.id}`)
        purgeTags.add(`collection:${row.id}`)
      }
      if (row.slug) purgeTags.add(`collection:${row.slug}`)
    }
  } catch (err) {
    incrementMetric('tenant_delete_scope_collect_failed_total', { step: 'collections' })
    logger.warn('tenant_delete_scope_collect_failed', {
      tenantId: tenant.id,
      step: 'collections',
      error: errorMessage(err),
      detail: 'no collection tags: content purge/invalidation is skipped for this tenant',
    })
  }

  try {
    // Live rows only (`deleted_at IS NULL`): those are exactly the rows no
    // sweeper will ever pick up after the tenant is gone.
    const usage = await assetsRepository.summarizeUsage(db, tenant.id)
    scope.assetCount = usage.assetCount
    scope.assetBytes = usage.totalBytes
  } catch (err) {
    incrementMetric('tenant_delete_scope_collect_failed_total', { step: 'assets_usage' })
    logger.warn('tenant_delete_scope_collect_failed', {
      tenantId: tenant.id,
      step: 'assets_usage',
      error: errorMessage(err),
      detail: 'the orphaned-asset count is unavailable; the residue stays unquantified',
    })
  }

  try {
    const { rows: handles, truncated: assetsTruncated } =
      await assetsRepository.findAllWithTruncation(db, tenant.id, {
        limit: TENANT_DELETE_ASSET_HANDLE_CAP,
      })
    scope.assetsTruncated = assetsTruncated
    scope.assetHandlesRead = handles.length
    for (const asset of handles) {
      // Spelled by the helper that writes the response header: a purge that
      // guesses the grammar does not match the edge. Asset rows are served
      // `immutable`, so an un-purged copy outlives every content TTL.
      const tag = buildAssetCacheTags(asset.id)
      if (tag) purgeTags.add(tag)
    }
  } catch (err) {
    incrementMetric('tenant_delete_scope_collect_failed_total', { step: 'assets_handles' })
    logger.warn('tenant_delete_scope_collect_failed', {
      tenantId: tenant.id,
      step: 'assets_handles',
      error: errorMessage(err),
      detail: 'no asset purge handles: immutable edge copies of this tenant stay until TTL',
    })
  }

  scope.purgeTags = [...purgeTags]
  const locales =
    Array.isArray(tenant.localeCatalog) && tenant.localeCatalog.length > 0
      ? tenant.localeCatalog.length
      : 1
  // One version key per (collection slug, catalog locale). A floor when the
  // collection read truncated.
  scope.versionKeys = scope.collectionsRead * locales

  return scope
}

/**
 * Best-effort teardown of a deleted tenant's cache footprint. Never throws.
 */
export async function reclaimDeletedTenant(params: {
  db: Database
  tenant: ReclamationTenant
  scope: TenantReclamationScope
  kv?: KVNamespace
  env?: Partial<Env>
}): Promise<TenantReclamationOutcome> {
  const { db, tenant, scope, kv, env } = params
  let cdnPurge: CdnPurgeStatus = 'not_attempted'
  let kvInvalidated = false
  let invalidatedKeys = 0

  // Step 1 — edge cache. Runs before KV on purpose: the KV bump only matters to
  // a reader that reaches origin, and the edge copy is the one that never does.
  if (!env) {
    incrementMetric('tenant_delete_cdn_purge_skipped_total', { reason: 'missing_env_binding' })
    logger.warn('tenant_delete_cache_teardown_skipped', {
      tenantId: tenant.id,
      step: 'cdn',
      reason: 'missing_env_binding',
      tags: scope.purgeTags.length,
      detail: 'no worker env on the delete path: edge copies of the deleted tenant serve until max-age + stale-if-error (24h)',
    })
  } else if (scope.purgeTags.length === 0) {
    cdnPurge = 'noop'
    logger.warn('tenant_delete_cache_teardown_skipped', {
      tenantId: tenant.id,
      step: 'cdn',
      reason: 'no_purge_tags',
      detail: 'no collection or asset tags could be resolved for this tenant; anything already cached at the edge cannot be named for purge',
    })
  } else {
    try {
      const result = await cdnPurgeService.purgeCloudflareCacheTags(env, scope.purgeTags)
      cdnPurge = result.outcome
      if (result.skipped || !result.success) {
        incrementMetric('tenant_delete_cdn_purge_incomplete_total', {
          reason: result.reason ?? result.outcome,
        })
        logger.warn('tenant_delete_cdn_purge_incomplete', {
          tenantId: tenant.id,
          slug: tenant.slug,
          outcome: result.outcome,
          reason: result.reason ?? '',
          tags: scope.purgeTags.length,
          tagsPurged: result.tagsPurged.length,
          detail: 'edge copies of the deleted tenant keep serving until max-age + stale-if-error (24h)',
        })
      }
    } catch (err) {
      // Step failures must not skip step 2: warn, do not throw, do not retry.
      cdnPurge = 'error'
      incrementMetric('tenant_delete_cdn_purge_incomplete_total', { reason: 'exception' })
      logger.warn('tenant_delete_cdn_purge_failed', {
        tenantId: tenant.id,
        slug: tenant.slug,
        tags: scope.purgeTags.length,
        error: errorMessage(err),
        detail: 'CDN purge failed after the tenant row was deleted; the delete still stands',
      })
    }
  }

  // Step 2 — KV snapshot invalidation, independent of step 1's outcome.
  if (!kv) {
    incrementMetric('tenant_delete_cache_teardown_skipped_total', { reason: 'missing_kv_binding' })
    logger.warn('tenant_delete_cache_teardown_skipped', {
      tenantId: tenant.id,
      step: 'kv',
      reason: 'missing_kv_binding',
      detail: 'no KV binding: version counters were not bumped, cached snapshots stay addressable to any reader that still resolves this tenant',
    })
  } else if (scope.mirrorTags.length === 0) {
    logger.info('tenant_delete_kv_invalidation_skipped', {
      tenantId: tenant.id,
      reason: 'no_mirror_tags',
    })
  } else {
    try {
      const result = await invalidateByTags(db, kv, scope.mirrorTags, {
        tenantScope: tenant.id,
      })
      invalidatedKeys = result.invalidatedKeys.length
      // Certification follows the attempt: a truncated purge-index read or a failed
      // counter bump means this tenant's snapshots are still reachable, so the
      // reclamation must not report itself as having invalidated the cache.
      const purgeFailures = result.failedKeys ?? []
      if (purgeFailures.length > 0 || result.truncated) {
        incrementMetric('tenant_delete_kv_invalidate_incomplete_total', {})
        logger.error('tenant_delete_kv_invalidate_incomplete', {
          tenantId: tenant.id,
          tags: scope.mirrorTags.length,
          invalidatedKeys,
          failedKeys: purgeFailures.length,
          truncated: result.truncated === true,
          detail: 'tenant is deleted but some snapshots stay reachable at their old version counter',
        })
      } else {
        kvInvalidated = true
      }
    } catch (err) {
      incrementMetric('tenant_delete_kv_invalidate_failed_total', {})
      logger.warn('tenant_delete_kv_invalidate_failed', {
        tenantId: tenant.id,
        tags: scope.mirrorTags.length,
        error: errorMessage(err),
        detail: 'KV version counters were not bumped for this tenant',
      })
    }
  }

  // Step 3 — the residue this lane cannot reclaim: TTL-less version counters.
  if (scope.versionKeys > 0) {
    incrementMetric('tenant_delete_kv_counters_orphaned_total', {})
    logger.warn('tenant_delete_kv_counters_orphaned', {
      tenantId: tenant.id,
      slug: tenant.slug,
      keyPrefix: `${tenant.id}:version:`,
      versionKeys: scope.versionKeys,
      collections: scope.collectionsRead,
      collectionsTruncated: scope.collectionsTruncated,
      kvInvalidated,
      detail: 'kv.service writes version counters with no TTL and exposes no tenant-scoped removal; these keys outlive the tenant permanently (count is an upper bound, a floor when collections truncated)',
    })
  }

  // Step 4 — the residue no sweeper will ever find: live asset rows + their R2 objects.
  if (scope.assetCount > 0) {
    incrementMetric('tenant_delete_orphaned_assets_total', {})
    logger.warn('tenant_delete_orphaned_assets', {
      tenantId: tenant.id,
      slug: tenant.slug,
      assetCount: scope.assetCount,
      assetBytes: scope.assetBytes,
      r2Prefix: `tenants/${tenant.id}/assets/`,
      purgeHandles: scope.assetHandlesRead,
      handlesTruncated: scope.assetsTruncated || scope.assetCount > scope.assetHandlesRead,
      detail: 'asset rows still have deleted_at NULL after the tenant is gone, so gcSoftDeleted never selects them and no r2_gc_outbox row exists: the R2 objects stay billed with no reclaim path',
    })
  }

  logger.info('tenant_delete_reclamation_done', {
    tenantId: tenant.id,
    cdnPurge,
    kvInvalidated,
    invalidatedKeys,
    purgeTags: scope.purgeTags.length,
    orphanedAssets: scope.assetCount,
    orphanedVersionKeys: scope.versionKeys,
  })

  return { cdnPurge, kvInvalidated, invalidatedKeys }
}
