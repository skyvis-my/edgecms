import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { invalidateByTags } from '@/cache/invalidation.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { commandsRepository } from '@/commands/commands.repository'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { entries, entryVersions, collections } from '@/database/schema'
import type { Env } from '@/env'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import type { EntryRow, EntryVersionRow } from '@/entries/entries.repository'
import type { ServiceResult } from '@/shared/types/result'
import { retentionService } from './retention.service'
import { ragService } from '@/ai/rag.service'
import { versioningRepository } from './versioning.repository'
import { clampPage, clampPerPage } from '@/shared/utils/pagination'

/**
 * Cache bindings a rollback may invalidate through. Optional so command/DO
 * callers without a request context keep working, but a caller that has `kv`
 * must pass it — otherwise the pre-rollback snapshot keeps being served.
 */
export interface RollbackCacheContext {
  kv?: KVNamespace
  env?: Partial<Env>
  deferredSource?: unknown
}

/** Diff entry for version comparison. */
export interface VersionDiffEntry {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

/** Single row in a version listing. Excludes the large `data` JSON snapshot. */
export type VersionListItem = Omit<EntryVersionRow, 'data'> & Partial<Pick<EntryVersionRow, 'data'>>

/** Paginated version list result. */
export interface VersionListResult {
  versions: VersionListItem[]
  total: number
  page: number
  perPage: number
  latestDiff: VersionDiffEntry[]
}

function computeFieldDiff(
  beforeData: Record<string, unknown>,
  afterData: Record<string, unknown>
): VersionDiffEntry[] {
  const diffs: VersionDiffEntry[] = []
  const allKeys = new Set([...Object.keys(beforeData), ...Object.keys(afterData)])

  for (const key of allKeys) {
    const beforeValue = beforeData[key]
    const afterValue = afterData[key]

    if (deepEqualJson(beforeValue, afterValue)) {
      continue
    }

    let action: 'add' | 'update' | 'remove'
    if (beforeValue === undefined && afterValue !== undefined) {
      action = 'add'
    } else if (beforeValue !== undefined && afterValue === undefined) {
      action = 'remove'
    } else {
      action = 'update'
    }

    diffs.push({
      field: key,
      before: beforeValue,
      after: afterValue,
      action,
    })
  }

  return diffs
}

/**
 * Resolve the denormalized tenant scope stored on an `entry_versions` snapshot.
 *
 * Snapshot rows must carry a concrete scope, never NULL: `listVersions` projects
 * the column to API consumers, and the column exists so history readers can
 * filter without joining `collections` (migration 0033). A NULL row is invisible
 * to any `WHERE tenant_id = ?` reader, and 0033's convergence backfill labels
 * unmatched rows 'global' (0033_tenant_columns_backfill.sql:106), so 'global' is
 * the codebase's explicit unscoped value.
 *
 * The request scope wins because tenant reads are fail-closed on
 * `collections.tenant_id` (entries.repository.ts:193-201): it is the authoritative
 * owner even when the entry's denormalized column was never backfilled.
 */
export function snapshotTenantId(
  scope: string | null | undefined,
  row?: { tenantId?: string | null } | null
): string {
  if (scope) return scope
  if (row?.tenantId) return row.tenantId
  // Both request scope and denormalized column are absent. Tenant-owned
  // rows are unreachable here (reads fail closed on collections.tenant_id),
  // so 'global' is the only consistent label — but a NULL-tenant legacy row
  // served without scope would be silently mislabeled. Stay loud instead
  // of throwing: snapshot writes run after the main mutation commits, so
  // failing here would report failure for a committed write.
  incrementMetric('snapshot_tenant_fallback_global_total')
  logger.warn('snapshot_tenant_fallback_global', {
    detail: 'no request scope and NULL denormalized tenant_id; labeling snapshot global',
  })
  return 'global'
}

/**
 * Non-blocking cache teardown after a successful rollback.
 *
 * The entry row now carries the rolled-back payload, but the read side serves
 * KV/edge snapshots keyed by a version counter — without a bump the
 * pre-rollback payload keeps being delivered. Publish/unpublish already do this
 * (see `entries/publishing-effects.ts`); rollback must not be the exception.
 *
 * Never fails the rollback: the write is committed by the time this runs, so a
 * cache-layer outage is logged and counted, not thrown.
 */
async function invalidateAfterRollback(
  db: Database,
  ctx: RollbackCacheContext | undefined,
  entry: Pick<EntryRow, 'collectionId'>,
  entryId: string,
  deferredSource?: unknown,
  tenantScope?: string | null
): Promise<void> {
  if (!ctx?.kv) {
    incrementMetric('rollback_cache_invalidation_skipped_total', { reason: 'missing_kv_binding' })
    logger.warn('rollback_cache_invalidation_skipped', {
      entryId,
      reason: 'missing_kv_binding',
      detail: 'caller supplied no KV binding: the pre-rollback snapshot stays reachable until TTL',
    })
    return
  }

  const cacheTags = [`collection:${entry.collectionId}`, `entry:${entryId}`]
  try {
    const result = await invalidateByTags(db, ctx.kv, cacheTags, { tenantScope })
    const failedKeys = result.failedKeys ?? []
    if (failedKeys.length > 0 || result.truncated) {
      // The rollback is committed, so this must not throw — but silence here would
      // report a rolled-back entry as delivered when stale snapshots still serve it.
      incrementMetric('rollback_cache_invalidation_skipped_total', { reason: 'purge_incomplete' })
      logger.error('rollback_cache_invalidation_incomplete', {
        entryId,
        collectionId: entry.collectionId,
        invalidatedKeys: result.invalidatedKeys.length,
        failedKeys: failedKeys.length,
        truncated: result.truncated === true,
        detail: 'version counters did not all move: the pre-rollback payload is still served until TTL',
      })
    }
  } catch (err) {
    incrementMetric('rollback_cache_invalidation_skipped_total', { reason: 'kv_invalidate_failed' })
    logger.error('rollback_cache_invalidation_failed', {
      entryId,
      collectionId: entry.collectionId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  if (ctx.env) {
    scheduleDeferredWork(
      deferredSource,
      cdnPurgeService.purgeCloudflareCacheTags(ctx.env, cacheTags),
      'rollback_cdn_purge'
    )
  }
}

/**
 * Refresh the rolled-back entry's Vectorize state (W5-06 P2).
 *
 * Rollback rewrites `data` in place, so a still-published row keeps ranking
 * on its PRE-rollback embedding (and hydration can resurrect the old snippet
 * when the restored text extracts empty). Published rows reindex from the
 * restored data; non-published rows tear down any lingering vector.
 * Best-effort deferred work — never fails the committed rollback.
 */
function scheduleRollbackVectorRefresh(
  db: Database,
  cacheCtx: RollbackCacheContext | undefined,
  entry: Pick<EntryRow, 'id' | 'status'>,
  tenantId?: string
): void {
  const env = cacheCtx?.env as Env | undefined
  if (!env) return
  if (entry.status === 'published') {
    scheduleDeferredWork(
      cacheCtx?.deferredSource,
      ragService.indexPublishedEntry(db, env, entry.id, tenantId),
      'rag_indexing'
    )
  } else {
    scheduleDeferredWork(
      cacheCtx?.deferredSource,
      ragService.removeEntryVectors(db, env, entry.id, tenantId),
      'rag_teardown'
    )
  }
}

/**
 * Business logic layer for version management.
 *
 * Provides version browsing, diff comparison, and rollback functionality.
 */
export const versioningService = {
  /**
   * List all versions for an entry with pagination.
   *
   * @param db - Database connection
   * @param entryId - Entry ID to list versions for
   * @param options - Pagination options
   * @param tenantId - Tenant scope (fail-closed: required for tenant entries)
   */
  async listVersions(
    db: Database,
    entryId: string,
    options: { page?: number; limit?: number } = {},
    tenantId?: string
  ): Promise<ServiceResult<VersionListResult>> {
    // Math.max(1, NaN) is NaN, and a NaN drizzle limit emits no LIMIT clause at
    // all, so both bounds come from the shared pagination clamps.
    const perPage = clampPerPage(options.limit, 20, 100)
    const page = clampPage(options.page, perPage)
    const offset = (page - 1) * perPage

    // Verify entry exists (tenant-scoped)
    const entry = await versioningRepository.findEntryById(db, entryId, tenantId)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    // Optimized SQL path: COUNT + projected page (excludes the large `data`
    // JSON blob) + a 2-row fetch for latestDiff. Used with a real Drizzle DB.
    if (db && typeof (db as unknown as { select?: unknown }).select === 'function') {
      const [countResult, versions] = await Promise.all([
        db
          .select({ count: sql<number>`count(*)` })
          .from(entryVersions)
          .where(eq(entryVersions.entryId, entryId)),
        db
          .select({
            id: entryVersions.id,
            entryId: entryVersions.entryId,
            tenantId: entryVersions.tenantId,
            version: entryVersions.version,
            createdBy: entryVersions.createdBy,
            createdAt: entryVersions.createdAt,
          })
          .from(entryVersions)
          .where(eq(entryVersions.entryId, entryId))
          .orderBy(desc(entryVersions.version))
          .limit(perPage)
          .offset(offset),
      ])
      const total = countResult[0]?.count ?? 0

      // latestDiff needs payloads. On page 1 the page rows are the newest, so
      // fetch full payloads only for the first two page rows instead of a
      // separate newestTwo query; other pages still fetch the two newest.
      let latestDiff: VersionDiffEntry[] = []
      if (page === 1 && versions.length >= 1) {
        const newestIds = versions.slice(0, 2).map((v) => v.id)
        const payloadRows = await db
          .select()
          .from(entryVersions)
          .where(inArray(entryVersions.id, newestIds))
          .orderBy(desc(entryVersions.version))
        if (payloadRows.length >= 2) {
          latestDiff = computeFieldDiff(payloadRows[1]?.data || {}, payloadRows[0]?.data || {})
        }
      } else {
        // latestDiff needs payloads: fetch only the two newest snapshots.
        const newestTwo = await db
          .select()
          .from(entryVersions)
          .where(eq(entryVersions.entryId, entryId))
          .orderBy(desc(entryVersions.version))
          .limit(2)
        latestDiff =
          newestTwo.length >= 2
            ? computeFieldDiff(newestTwo[1]?.data || {}, newestTwo[0]?.data || {})
            : []
      }

      return {
        success: true,
        data: { versions, total, page, perPage, latestDiff },
      }
    }

    // Fallback for mocked DBs (unit tests): paginate in memory.
    const allVersions = await versioningRepository.findVersions(db, entryId)
    const total = allVersions.length

    // Apply pagination
    const versions = allVersions.slice(offset, offset + perPage)
    const latestDiff =
      allVersions.length >= 2
        ? computeFieldDiff(allVersions[1]?.data || {}, allVersions[0]?.data || {})
        : []

    return {
      success: true,
      data: { versions, total, page, perPage, latestDiff },
    }
  },

  /**
   * Get a single version by entry ID and version ID.
   *
   * @param db - Database connection
   * @param entryId - Entry ID
   * @param versionId - Version ID to retrieve
   * @param tenantId - Tenant scope (fail-closed: required for tenant entries)
   */
  async getVersion(
    db: Database,
    entryId: string,
    versionId: string,
    tenantId?: string
  ): Promise<ServiceResult<EntryVersionRow>> {
    // Verify entry exists (tenant-scoped)
    const entry = await versioningRepository.findEntryById(db, entryId, tenantId)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    // Optimized SQL path: single indexed lookup scoped to (id, entryId).
    if (db && typeof (db as unknown as { select?: unknown }).select === 'function') {
      const rows = await db
        .select()
        .from(entryVersions)
        .where(and(eq(entryVersions.id, versionId), eq(entryVersions.entryId, entryId)))
        .limit(1)
      const version = rows[0]
      if (!version) {
        return {
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: `Version '${versionId}' not found for entry '${entryId}'`,
          },
        }
      }
      return { success: true, data: version }
    }

    // Fallback for mocked DBs: direct indexed lookup by version ID with fallback for custom mocks
    let version: EntryVersionRow | undefined
    if (typeof versioningRepository.findVersionById === 'function') {
      const v = await versioningRepository.findVersionById(db, versionId)
      if (v && (!v.entryId || v.entryId === entryId)) {
        version = v
      }
    } else {
      const versions = await versioningRepository.findVersions(db, entryId)
      version = versions.find((v) => v.id === versionId)
    }

    if (!version) {
      return {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `Version '${versionId}' not found for entry '${entryId}'`,
        },
      }
    }

    return { success: true, data: version }
  },

  /**
   * Compute field-level diff between two versions.
   *
   * @param db - Database connection
   * @param entryId - Entry ID
   * @param versionId1 - First version ID (older)
   * @param versionId2 - Second version ID (newer)
   * @param tenantId - Tenant scope (fail-closed: required for tenant entries)
   */
  async diffVersions(
    db: Database,
    entryId: string,
    versionId1: string,
    versionId2: string,
    tenantId?: string
  ): Promise<ServiceResult<VersionDiffEntry[]>> {
    // Fetch both versions in parallel (independent indexed lookups).
    const [version1Result, version2Result] = await Promise.all([
      versioningService.getVersion(db, entryId, versionId1, tenantId),
      versioningService.getVersion(db, entryId, versionId2, tenantId),
    ])
    if (!version1Result.success) {
      return version1Result
    }
    if (!version2Result.success) {
      return version2Result
    }

    const version1 = version1Result.data
    const version2 = version2Result.data

    return { success: true, data: computeFieldDiff(version1.data || {}, version2.data || {}) }
  },

  /**
   * Rollback an entry to a previous version.
   *
   * Creates a NEW version with data from the specified historical version,
   * and updates the entry's current data. Does NOT delete intermediate versions.
   *
   * @param db - Database connection
   * @param entryId - Entry ID to rollback
   * @param versionId - Version ID to rollback to
   * @param userId - User performing the rollback
   * @param tenantId - Tenant scope (fail-closed: required for tenant entries)
   * @param cacheCtx - KV/CDN bindings used to invalidate the stale snapshot
   */
  async rollback(
    db: Database,
    entryId: string,
    versionId: string,
    userId?: string,
    tenantId?: string,
    cacheCtx?: RollbackCacheContext
  ): Promise<ServiceResult<{ entry: EntryRow; newVersion: EntryVersionRow }>> {
    // Fetch target version + current entry in parallel (independent reads).
    const [versionResult, entry] = await Promise.all([
      versioningService.getVersion(db, entryId, versionId, tenantId),
      versioningRepository.findEntryById(db, entryId, tenantId),
    ])
    if (!versionResult.success) {
      return versionResult
    }

    const targetVersion = versionResult.data

    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    const now = new Date().toISOString()
    const newVersionNumber = entry.version + 1
    // Prefer atomic batch (entry update + version row) on real D1; mocks without
    // batch use the sequential path below with revert on failure.
    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    if (hasBatch) {
      try {
        const updateBuilder = db
          .update(entries)
          .set({ data: targetVersion.data || {}, version: newVersionNumber, updatedAt: now })
          .where(
            and(
              eq(entries.id, entryId),
              eq(entries.version, entry.version),
              sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId})`
            )
          )
          .returning()
        // Do NOT shadow the `versionId` parameter: it identifies the SOURCE
        // version being rolled back to and is the rollback provenance.
        const newVersionRowId = crypto.randomUUID()
        const versionBuilder = db
          .insert(entryVersions)
          .values({
            id: newVersionRowId,
            entryId,
            tenantId: snapshotTenantId(tenantId, entry),
            version: newVersionNumber,
            data: targetVersion.data || {},
            createdBy: userId ?? null,
            createdAt: now,
          })
          .returning()
        const [updatedRows, versionRows] = (await (
          db as unknown as { batch: (q: unknown[]) => Promise<unknown[][]> }
        ).batch([updateBuilder, versionBuilder])) as unknown as [
          EntryRow[],
          EntryVersionRow[],
        ]
        const batchUpdated = updatedRows[0]
        const batchVersion = versionRows[0]
        if (batchUpdated && batchVersion) {
          try {
            await commandsRepository.insertChangeLogEntries({
              db,
              commandId: null,
              entries: [
                {
                  entityType: 'entry',
                  entityId: entryId,
                  action: 'update',
                  changes: {
                    ...(batchUpdated.data as Record<string, unknown>),
                    // Provenance = the SOURCE version id (parameter), matching
                    // the sequential path below — not the new row's id.
                    _rollbackFromVersion: versionId,
                  },
                },
              ],
              tenantScope: tenantId ?? null,
              timestamp: now,
            })
          } catch (err) {
            logger.error('rollback_changelog_write_failed', { error: err instanceof Error ? err.message : String(err) })
          }
          await invalidateAfterRollback(
            db,
            cacheCtx,
            batchUpdated,
            entryId,
            cacheCtx?.deferredSource,
            tenantId
          )
          scheduleDeferredWork(
            cacheCtx?.deferredSource,
            retentionService.enforceRetention(db, entryId, {}, tenantId),
            'version_retention'
          )
          scheduleRollbackVectorRefresh(db, cacheCtx, batchUpdated, tenantId)
          return { success: true, data: { entry: batchUpdated, newVersion: batchVersion } }
        }
        // Batch driver returned no rows (mock) — fall through to sequential path.
      } catch {
        // Fall through to sequential path.
      }
    }
    // Update entry with expected version check first
    const updateFn =
      typeof versioningRepository.updateWithExpectedVersion === 'function'
        ? () =>
            versioningRepository.updateWithExpectedVersion(db, entryId, entry.version, {
              data: targetVersion.data || {},
              version: newVersionNumber,
              updatedAt: now,
            }, tenantId)
        : () =>
            versioningRepository.updateEntry(db, entryId, {
              data: targetVersion.data || {},
              version: newVersionNumber,
              updatedAt: now,
            }, tenantId)

    const updated = await updateFn()

    if (!updated) {
      return {
        success: false,
        error: { code: 'ROLLBACK_FAILED', message: 'Failed to update entry during rollback: version mismatch or entry missing' },
      }
    }

    // Create new version record with the rolled-back data
    let newVersion
    try {
      newVersion = await versioningRepository.createVersion(db, {
        id: crypto.randomUUID(),
        entryId,
        tenantId: snapshotTenantId(tenantId, entry),
        version: newVersionNumber,
        data: targetVersion.data || {},
        createdBy: userId ?? null,
        createdAt: now,
      })
    } catch (createErr) {
      // Revert entry to prevent desynchronization
      await versioningRepository.updateEntry(db, entryId, {
        data: entry.data || {},
        version: entry.version,
        updatedAt: entry.updatedAt,
      }, tenantId)
      throw createErr
    }

    // Write changelog entry (non-blocking — never fail the rollback)
    try {
      await commandsRepository.insertChangeLogEntries({
        db,
        commandId: null,
        entries: [
          {
            entityType: 'entry',
            entityId: entryId,
            action: 'update',
            changes: {
              ...(updated.data as Record<string, unknown>),
              _rollbackFromVersion: versionId,
            },
          },
        ],
        tenantScope: tenantId ?? null,
        timestamp: now,
      })
    } catch (err) {
      logger.error('rollback_changelog_write_failed', { error: err instanceof Error ? err.message : String(err) })
    }

    await invalidateAfterRollback(db, cacheCtx, updated, entryId, cacheCtx?.deferredSource, tenantId)

    scheduleDeferredWork(
      cacheCtx?.deferredSource,
      retentionService.enforceRetention(db, entryId, {}, tenantId),
      'version_retention'
    )
    scheduleRollbackVectorRefresh(db, cacheCtx, updated, tenantId)

    return {
      success: true,
      data: {
        entry: updated,
        newVersion,
      },
    }
  },
}
