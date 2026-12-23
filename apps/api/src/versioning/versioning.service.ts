import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import { clampPage, clampPerPage } from '@/shared/utils/pagination'
import { collectionsRepository } from '@/collections/collections.repository'
import { commandsRepository } from '@/commands/commands.repository'
import { publishSyncEvent } from '@/sync/sync-events'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { projectEntryDataWithSchema } from '@/entries/schema-projection'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { syncEntryRelationRows, validateEntryFieldData, validateEntryMediaAssets, validateEntryRelationTargets, validateLocalizedFields } from '@/entries/entries.service'
import { collectAssetIdsFromEntryData } from '@/entries/publishing-effects'
import type { EntryRow, EntryVersionRow } from '@/entries/entries.repository'
import type { ServiceResult } from '@/shared/types/result'
import { retentionService } from './retention.service'
import { invalidateByTags } from '@/cache/invalidation.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import type { Env } from '@/env'
import { versioningRepository } from './versioning.repository'
import { ragService } from '@/ai/rag.service'
import { ftsService } from '@/search/fts.service'

interface VersionDiffEntry {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

type VersionListItem = Omit<EntryVersionRow, 'data'> & Partial<Pick<EntryVersionRow, 'data'>>

interface VersionListResult {
  versions: VersionListItem[]
  total: number
  page: number
  perPage: number
  latestDiff: VersionDiffEntry[]
}

export function snapshotTenantId(
  scope: string | null | undefined,
  row?: { tenantId?: string | null } | null
): string {
  if (scope) return scope
  if (row?.tenantId) return row.tenantId
  // R16 P7 (MAIN parity): stay loud instead of throwing — snapshot writes
  // run after the main mutation commits.
  incrementMetric('snapshot_tenant_fallback_global_total')
  logger.warn('snapshot_tenant_fallback_global', {
    detail: 'no request scope and NULL denormalized tenant_id; labeling snapshot global',
  })
  return 'global'
}

function diffAction(
  beforeValue: unknown,
  afterValue: unknown
): 'add' | 'update' | 'remove' {
  if (beforeValue === undefined) return 'add'
  if (afterValue === undefined) return 'remove'
  return 'update'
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

    const action = diffAction(beforeValue, afterValue)

    diffs.push({
      field: key,
      before: beforeValue,
      after: afterValue,
      action,
    })
  }

  return diffs
}

async function computeLatestDiff(
  db: Database,
  entryId: string,
  page: number,
  pageRows: Array<{ id: string }>
): Promise<VersionDiffEntry[]> {
  const select = (db as unknown as {
    select: (fields?: Record<string, unknown>) => {
      from: (t: typeof entryVersions) => {
        where: (c: unknown) => {
          orderBy: (o: unknown) => { limit: (n: number) => Promise<Array<{ id: string; data?: Record<string, unknown> }>> } & Promise<
            Array<{ id: string; data?: Record<string, unknown> }>
          >
        }
      }
    }
  }).select
  if (page === 1 && pageRows.length >= 1) {
    const newestIds = pageRows.slice(0, 2).map((v) => v.id)
    const payloadRows = await select().from(entryVersions).where(inArray(entryVersions.id, newestIds)).orderBy(desc(entryVersions.version))
    return payloadRows.length >= 2
      ? computeFieldDiff(payloadRows[1]?.data || {}, payloadRows[0]?.data || {})
      : []
  }
  const newestTwo = await select()
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
    .orderBy(desc(entryVersions.version))
    .limit(2)
  return newestTwo.length >= 2
    ? computeFieldDiff(newestTwo[1]?.data || {}, newestTwo[0]?.data || {})
    : []
}

async function restoreDataForCollection(
  db: Database,
  entry: EntryRow,
  targetVersion: EntryVersionRow,
  tenantId?: string | null
): Promise<Record<string, unknown>> {
  let restoredData = (targetVersion.data || {}) as Record<string, unknown>
  if (!entry.collectionId) return restoredData
  try {
    const collection = await collectionsRepository.findById(db, entry.collectionId, tenantId ?? undefined)
    if (collection?.fields && Array.isArray(collection.fields)) {
      return projectEntryDataWithSchema(restoredData, collection.fields)
    }
  } catch {
  }
  return restoredData
}

async function recordRollbackChange(
  db: Database,
  entryId: string,
  updatedEntry: EntryRow,
  rolledBackToVersionId: string,
  tenantScope: string | null | undefined,
  timestamp: string
): Promise<{ changelogWriteFailed: boolean; relationsSyncFailed: boolean }> {
  // R41 PE-116: retry once (transient D1 errors); on continued failure
  // report it so the caller flags changelogWriteFailed on the result
  // instead of swallowing the sync-feed gap.
  let changelogErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await commandsRepository.insertChangeLogEntries({
        db,
        commandId: null,
        entries: [
          {
            entityType: 'entry',
            entityId: entryId,
            action: 'update',
            // R8 P1#11 (MAIN parity): full entry row, not just .data — the
            // sync pull pushes this payload into the Dexie store by keyPath id.
            changes: {
              ...(updatedEntry as unknown as Record<string, unknown>),
              _rollbackFromVersion: rolledBackToVersionId,
            },
          },
        ],
        tenantScope: tenantScope ?? null,
        timestamp,
      })
      changelogErr = undefined
        // PE-267: rollback announce (sync subscribers poll otherwise).
        publishSyncEvent(
          { type: 'change', timestamp: new Date().toISOString() },
          tenantScope?.trim() || 'global'
        )
      break
    } catch (err) {
      changelogErr = err
    }
  }
  if (changelogErr !== undefined) {
    logger.error('rollback_changelog_write_failed', { error: changelogErr instanceof Error ? changelogErr.message : String(changelogErr) })
    incrementMetric('rollback_changelog_write_failed_total')
  }
  // R8 P1#3 (MAIN parity): reconcile relations rows to rolled-back data.
  let relationsSyncFailed = false
  try {
    const collection = await collectionsRepository.findById(
      db,
      updatedEntry.collectionId,
      tenantScope ?? undefined
    )
    if (collection) {
      await syncEntryRelationRows(
        db,
        collection,
        entryId,
        (updatedEntry.data ?? {}) as Record<string, unknown>,
        tenantScope ?? undefined
      )
    }
  } catch (err) {
    // R42 PE-168: signalled on the result (was warn-only swallow).
    relationsSyncFailed = true
    logger.warn('rollback_relation_rows_sync_failed', {
      entryId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return { changelogWriteFailed: changelogErr !== undefined, relationsSyncFailed }
}


/** Cache bindings a rollback may invalidate through. Optional for command/DO callers. */
export interface RollbackCacheContext {
  kv?: KVNamespace
  env?: Env
  deferredSource?: unknown
}

/**
 * R7 P1 (MAIN/SAAS parity): rollback rewrites data/status in place, so
 * both indexes must follow — RAG reindex/teardown and the published-only
 * FTS sync/remove. Previously PUBLIC rollback invalidated caches only,
 * leaving the pre-rollback embedding ranking (and hydrating) forever.
 */
function scheduleRollbackIndexRefresh(
  db: Database,
  cacheCtx: RollbackCacheContext | undefined,
  entry: Pick<EntryRow, 'id' | 'collectionId' | 'status' | 'data' | 'slug'>,
  tenantId?: string | null
): void {
  const tenantScope = tenantId ?? undefined
  scheduleDeferredWork(
    cacheCtx?.deferredSource,
    entry.status === 'published'
      ? ftsService.syncPublishedEntry(db, {
          id: entry.id,
          tenantId: tenantScope,
          collectionId: entry.collectionId,
          data: entry.data,
          slug: entry.slug,
        })
      : ftsService.removeEntry(db, entry.id, tenantScope),
    'fts_rollback_refresh'
  )
  const env = cacheCtx?.env
  if (!env) return
  scheduleDeferredWork(
    cacheCtx?.deferredSource,
    entry.status === 'published'
      ? ragService.indexPublishedEntry(db, env, entry.id, tenantScope)
      : ragService.removePublishedEntry(env, entry.id, tenantScope),
    'rag_rollback_refresh'
  )
}

/**
 * Non-blocking cache teardown after a successful rollback (MAIN parity):
 * without a version-counter bump the pre-rollback KV/edge snapshot keeps
 * being served. Never fails the rollback (write already committed).
 * Note: fork `invalidateByTags` has no tenantScope/truncated variants.
 */
async function invalidateAfterRollback(
  db: Database,
  ctx: RollbackCacheContext | undefined,
  entry: Pick<EntryRow, 'collectionId'>,
  entryId: string,
  deferredSource?: unknown
): Promise<void> {
  if (!ctx?.kv) {
    logger.warn('rollback_cache_invalidation_skipped', {
      entryId,
      reason: 'missing_kv_binding',
      detail: 'caller supplied no KV binding: the pre-rollback snapshot stays reachable until TTL',
    })
    return
  }
  const cacheTags = [`collection:${entry.collectionId}`, `entry:${entryId}`]
  try {
    const result = await invalidateByTags(db, ctx.kv, cacheTags)
    if (result.failedKeys.length > 0 || result.truncated) {
      logger.error('rollback_cache_invalidation_incomplete', {
        entryId,
        collectionId: entry.collectionId,
        invalidatedKeys: result.invalidatedKeys.length,
        failedKeys: result.failedKeys.length,
        truncated: result.truncated === true,
        detail: 'version counters did not all move: the pre-rollback payload is still served until TTL',
      })
    }
  } catch (err) {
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

// MAIN-parity excerpt
/** True for SQLite/D1 unique-constraint violations (lost insert races). */
function isUniqueConstraintError(err: unknown): boolean {
  let cause: unknown = err
  while (cause instanceof Error) {
    if (/UNIQUE constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(cause.message)) return true
    cause = cause.cause
  }
  return typeof cause === 'string' && /UNIQUE constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(cause)
}

export const versioningService = {
  async listVersions(
    db: Database,
    entryId: string,
    options: { page?: number; limit?: number } = {},
    tenantId?: string
  ): Promise<ServiceResult<VersionListResult>> {
    const perPage = clampPerPage(options.limit, 20, 100)
    const page = clampPage(options.page, perPage)
    const offset = (page - 1) * perPage

    const entry = await versioningRepository.findEntryById(db, entryId, tenantId)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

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

      const latestDiff = await computeLatestDiff(db, entryId, page, versions)

      return {
        success: true,
        data: { versions, total, page, perPage, latestDiff },
      }
    }

    const allVersions = await versioningRepository.findVersions(db, entryId)
    const total = allVersions.length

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

  async getVersion(
    db: Database,
    entryId: string,
    versionId: string,
    tenantId?: string
  ): Promise<ServiceResult<EntryVersionRow>> {
    const entry = await versioningRepository.findEntryById(db, entryId, tenantId)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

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

  async diffVersions(
    db: Database,
    entryId: string,
    versionId1: string,
    versionId2: string,
    tenantId?: string
  ): Promise<ServiceResult<VersionDiffEntry[]>> {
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

  async rollback(
    db: Database,
    entryId: string,
    versionId: string,
    userId?: string,
    tenantId?: string | null,
    cacheCtx?: RollbackCacheContext,
    idempotencyKey?: string
  ): Promise<ServiceResult<{ entry: EntryRow; newVersion: EntryVersionRow }>> {
    const tenantScope = tenantId ?? undefined
    const [versionResult, entry] = await Promise.all([
      versioningService.getVersion(db, entryId, versionId, tenantScope),
      versioningRepository.findEntryById(db, entryId, tenantScope),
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

    // R36 P3-B: revalidate the restored snapshot against the CURRENT
    // collection schema before it replaces the live row. Published/
    // scheduled entries must satisfy required fields; drafts validate
    // present-field types only.
    const rollbackCollection = await collectionsRepository
      .findById(db, entry.collectionId, tenantId ?? undefined)
      .catch(() => undefined)
    if (
      !rollbackCollection &&
      (entry.status === 'published' || entry.status === 'scheduled')
    ) {
      // R37 P3: never apply an unvalidated snapshot to a live row.
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Cannot revalidate rollback snapshot: collection could not be resolved',
        },
      }
    }
    if (rollbackCollection) {
      // R40 PE-23 (MAIN parity): validate the PROJECTED snapshot —
      // defaultValue/renamedFrom-satisfied snapshots falsely rejected on
      // the raw shape, and stale relation keys escaped target checks.
      const restoredData = projectEntryDataWithSchema(
        (targetVersion.data ?? {}) as Record<string, unknown>,
        rollbackCollection.fields
      )
      const rollbackValidation = validateEntryFieldData(
        restoredData,
        rollbackCollection.fields,
        entry.status === 'published' || entry.status === 'scheduled'
      )
      if (!rollbackValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: rollbackValidation.error },
        }
      }
      // R38 P2: published/scheduled rollbacks also revalidate relation
      // targets on the restored snapshot (drafts prune-only via sync).
      if (entry.status === 'published' || entry.status === 'scheduled') {
        // R43 PE-209: locale shape revalidated on the restored snapshot —
        // a snapshot taken before supportedLocales narrowed must not
        // ship dead locale keys live.
        const rollbackLocaleValidation = validateLocalizedFields(
          restoredData,
          rollbackCollection.fields,
          rollbackCollection.supportedLocales
        )
        if (!rollbackLocaleValidation.valid) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: rollbackLocaleValidation.error },
          }
        }
        const rollbackRelationError = await validateEntryRelationTargets(
          db,
          rollbackCollection,
          restoredData,
          tenantId ?? undefined
        )
        if (rollbackRelationError) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: rollbackRelationError },
          }
        }
        // R42 PE-135: media assets revalidate too — a snapshot taken
        // before its asset was deleted (or before accept/maxSize was
        // tightened) must not ship the dead/oversize ref live.
        const rollbackMediaError = await validateEntryMediaAssets(
          db,
          rollbackCollection,
          restoredData,
          tenantId ?? undefined
        )
        if (rollbackMediaError) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: rollbackMediaError },
          }
        }
      }
    }

    const now = new Date().toISOString()
    const newVersionNumber = entry.version + 1

    const ledgerEnvelope = {
      type: 'updateEntry',
      payload: { entryId, versionId },
      actor: { userId: userId ?? 'system', source: 'admin' },
      timestamp: now,
    } as Parameters<typeof commandsRepository.reserveCommandSlot>[0]['envelope']
    // The slot binds tenant + entry + source version + caller key: without
    // the payload segments, the same key replayed against a different
    // entry wedged as CONFLICT and a different version returned the first
    // rollback's stored result.
    let ledgerId: string | null = idempotencyKey
      ? `rollback:${tenantId ?? 'global'}:${entryId}:${versionId}:${idempotencyKey}`
      : null
    let ledgerReserved = false
    const finalizeLedger = async (
      status: 'success' | 'failed',
      result?: Record<string, unknown> | null
    ) => {
      if (!ledgerId || !ledgerReserved) return
      try {
        await commandsRepository.insertProcessedCommand({
          db,
          commandId: ledgerId,
          envelope: ledgerEnvelope,
          status,
          tenantScope: tenantId ?? null,
          result: result ?? null,
          executedAt: new Date().toISOString(),
        })
      } catch (err) {
        logger.error('rollback_idempotency_finalize_failed', {
          entryId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (ledgerId) {
      try {
        const existing = await commandsRepository.findById(db, ledgerId, tenantId ?? null)
        const storedVersionId = (
          existing?.result as { newVersionId?: string } | null | undefined
        )?.newVersionId
        if (existing?.status === 'success' && storedVersionId) {
          const stored = await versioningService.getVersion(db, entryId, storedVersionId, tenantScope)
          if (stored.success) {
            // Return the entry snapshot stored at finalize time so the
            // replayed pair describes one state, even if the entry has
            // since been edited again.
            const storedEntry = (existing.result as { entry?: EntryRow } | null | undefined)?.entry
            return { success: true, data: { entry: storedEntry ?? entry, newVersion: stored.data } }
          }
        }
        // R5 P2 #38/#40/#43/#45: any existing slot that reaches here cannot
        // serve its stored outcome (usable 'success' returned above). The
        // old shape wedged every such key permanently as CONFLICT:
        // 'failed' slots (finalize-on-error) could never re-execute, and
        // 'success' slots whose newVersion row was retention-pruned (or
        // whose result lacks newVersionId) could never be read back.
        // Reclaim under the executedAt CAS instead: 'failed' has no live
        // holder by construction (staleness skipped); 'success'-unusable
        // re-applies the same target data convergently under the
        // staleness bound. Only a FRESH 'pending' holder keeps CONFLICT.
        if (existing) {
          const livePending =
            existing.status === 'pending' &&
            !commandsRepository.isCommandSlotStale(existing.executedAt)
          if (livePending) {
            return {
              success: false,
              error: {
                code: 'CONFLICT',
                message: 'Rollback already in progress for this idempotency key',
              },
            }
          }
          const tookOver = await commandsRepository.takeOverStaleCommandSlot({
            db,
            commandId: ledgerId,
            tenantScope: tenantId ?? null,
            staleExecutedAt: existing.executedAt,
            allowStatuses: [existing.status],
            ignoreStaleness: existing.status === 'failed',
          })
          if (tookOver) {
            ledgerReserved = true
          } else {
            return {
              success: false,
              error: {
                code: 'CONFLICT',
                message: 'Rollback already in progress for this idempotency key',
              },
            }
          }
        }
        // Skip the reserve after a successful stale takeover: the slot row
        // already exists (ours now), so reserving again throws unique and
        // wedges the key as 'already in progress' forever.
        if (!ledgerReserved) {
          await commandsRepository.reserveCommandSlot({
            db,
            commandId: ledgerId,
            envelope: ledgerEnvelope,
            tenantScope: tenantId ?? null,
            executedAt: now,
          })
          ledgerReserved = true
        }
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          // Lost the reserve race: a concurrent duplicate holds (or just
          // completed) this slot. Degrading to unguarded apply here would
          // double-apply under concurrency; answer from the winner's row.
          const raced = await commandsRepository.findById(db, ledgerId, tenantId ?? null).catch(() => null)
          const racedVersionId = (raced?.result as { newVersionId?: string } | null | undefined)?.newVersionId
          if (raced?.status === 'success' && racedVersionId) {
            const stored = await versioningService.getVersion(db, entryId, racedVersionId, tenantScope)
            if (stored.success) {
              const storedEntry = (raced.result as { entry?: EntryRow } | null | undefined)?.entry
              return { success: true, data: { entry: storedEntry ?? entry, newVersion: stored.data } }
            }
          }
          return {
            success: false,
            error: {
              code: 'CONFLICT',
              message: 'Rollback already in progress for this idempotency key',
            },
          }
        }
        logger.error('rollback_idempotency_reserve_failed_un guarded', {
          entryId,
          error: err instanceof Error ? err.message : String(err),
        })
        ledgerId = null
      }
    }

    const restoredData = await restoreDataForCollection(db, entry, targetVersion, tenantScope)

    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    // R41 PE-116: hoisted for the fallthrough orphan cleanup; naming it
    // newVersionRowId also stops shadowing the SOURCE versionId parameter
    // (the batch leg recorded the NEW row id as rollback provenance).
    let newVersionRowId: string | undefined
    if (hasBatch) {
      try {
        const updateConditions = [eq(entries.id, entryId), eq(entries.version, entry.version)]
        if (tenantScope) {
          updateConditions.push(
            sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantScope})`
          )
        }
        const updateBuilder = db
          .update(entries)
          .set({ data: restoredData, version: newVersionNumber, updatedAt: now })
          .where(and(...updateConditions))
          .returning()
        newVersionRowId = crypto.randomUUID()
        // R10 P1-04 (MAIN entries-batch parity): correlated subqueries +
        // ON CONFLICT DO NOTHING; the unconditional insert orphaned a
        // version row whenever the CAS leg missed.
        const writtenVersion = sql`(SELECT ${entries.version} FROM ${entries} WHERE ${entries.id} = ${entryId})`
        const writtenData = sql`(SELECT ${entries.data} FROM ${entries} WHERE ${entries.id} = ${entryId})`
        const versionBuilder = db
          .insert(entryVersions)
          .values({
            id: newVersionRowId,
            entryId,
            version: writtenVersion as unknown as number,
            data: writtenData as unknown as Record<string, unknown>,
            createdBy: userId ?? null,
            createdAt: now,
          })
          .onConflictDoNothing({ target: [entryVersions.entryId, entryVersions.version] })
          .returning()
        const [updatedRows, versionRows] = (await (
          db as unknown as { batch: (q: unknown[]) => Promise<unknown[][]> }
        ).batch([updateBuilder, versionBuilder])) as unknown as [
          EntryRow[],
          EntryVersionRow[],
        ]
        const batchUpdated = updatedRows[0]
        const batchVersion = versionRows[0]
        if (!batchUpdated && (batchVersion || updatedRows.length === 0)) {
          // R10 P1-04: CAS missed — remove any orphan version row and fail
          // honestly instead of falling through to a blind sequential retry.
          await db.delete(entryVersions).where(eq(entryVersions.id, newVersionRowId)).catch(() => undefined)
          await finalizeLedger('failed')
          return {
            success: false,
            error: { code: 'ROLLBACK_FAILED', message: 'Failed to update entry during rollback: version mismatch or entry missing' },
          }
        }
        if (batchUpdated) {
          // R42 PE-142: update leg landed, version leg conflicted —
          // complete the legs from the returned row (see MAIN).
          const effectiveBatchVersion =
            batchVersion ??
            (await versioningRepository
              .findVersions(db, entryId)
              .then((rows) => rows.find((v) => v.version === batchUpdated.version))
              .catch(() => undefined)) ??
            ({
              id: newVersionRowId,
              entryId,
              version: batchUpdated.version,
              data: batchUpdated.data,
              createdBy: userId ?? null,
              createdAt: now,
            } as NonNullable<typeof batchVersion>)
          // R16 P6 (MAIN parity): finalize LAST — success before the legs
          // meant a kill/error between them replayed as success with the
          // changelog/cache/FTS legs never written.
          const { changelogWriteFailed, relationsSyncFailed } = await recordRollbackChange(db, entryId, batchUpdated, versionId, tenantId, now)
          scheduleDeferredWork(
            undefined,
            retentionService.enforceRetention(db, entryId, {}, tenantScope),
            'version_retention'
          )
          await invalidateAfterRollback(db, cacheCtx, batchUpdated, entryId, cacheCtx?.deferredSource)
          scheduleRollbackIndexRefresh(db, cacheCtx, batchUpdated, tenantId)

          // R23 P2-03: rollback purges assets the snapshot no longer references.
          if (entry?.status === 'published') {
            const stillReferenced = new Set(collectAssetIdsFromEntryData(batchUpdated.data))
            const removedTags = collectAssetIdsFromEntryData(entry.data)
              .filter((assetId) => !stillReferenced.has(assetId))
              .map((assetId) => `t:${tenantScope?.trim() || 'global'}:a:${assetId}`)
            for (let i = 0; i < removedTags.length; i += 100) {
              scheduleDeferredWork(
                cacheCtx?.deferredSource,
                cdnPurgeService.purgeCloudflareCacheTags(cacheCtx?.env, removedTags.slice(i, i + 100)),
                'asset_cache_purge_edited'
              )
            }
          }
          await finalizeLedger('success', { newVersionId: effectiveBatchVersion.id, entryId, entry: batchUpdated })
          return { success: true, data: { entry: batchUpdated, newVersion: effectiveBatchVersion, ...(changelogWriteFailed ? { changelogWriteFailed: true } : {}), ...(relationsSyncFailed ? { relationsSyncFailed: true } : {}) } }
        }
      } catch {
      }
      // R41 PE-116: remove any orphan version row the batch legs wrote
      // before falling through to the sequential re-drive.
      if (newVersionRowId) {
        await db.delete(entryVersions).where(eq(entryVersions.id, newVersionRowId)).catch(() => undefined)
      }
    }
    const updateFn =
      typeof versioningRepository.updateWithExpectedVersion === 'function'
        ? () =>
            versioningRepository.updateWithExpectedVersion(db, entryId, entry.version, {
              data: restoredData,
              version: newVersionNumber,
              updatedAt: now,
            }, tenantScope)
        : () =>
            versioningRepository.updateEntry(db, entryId, {
              data: restoredData,
              version: newVersionNumber,
              updatedAt: now,
            }, tenantScope)

    let updated: Awaited<ReturnType<typeof updateFn>>
    try {
      updated = await updateFn()
    } catch (updateErr) {
      await finalizeLedger('failed')
      throw updateErr
    }

    if (!updated) {
      await finalizeLedger('failed')
      return {
        success: false,
        error: { code: 'ROLLBACK_FAILED', message: 'Failed to update entry during rollback: version mismatch or entry missing' },
      }
    }

    let newVersion
    try {
      newVersion = await versioningRepository.createVersion(db, {
        id: crypto.randomUUID(),
        entryId,
        version: newVersionNumber,
        data: restoredData,
        createdBy: userId ?? null,
        createdAt: now,
      })
    } catch (createErr) {
      // R10 P1-04: fenced revert — never clobber an intervening writer.
      if (typeof versioningRepository.updateWithExpectedVersion === 'function') {
        const reverted = await versioningRepository
          .updateWithExpectedVersion(db, entryId, newVersionNumber, {
            data: entry.data || {},
            version: entry.version,
            updatedAt: entry.updatedAt,
          }, tenantScope)
          .catch(() => null)
        if (!reverted) {
          logger.warn('rollback_revert_skipped_intervening_write', { entryId, newVersionNumber })
        }
      } else {
        await versioningRepository.updateEntry(db, entryId, {
          data: entry.data || {},
          version: entry.version,
          updatedAt: entry.updatedAt,
        }, tenantScope)
      }
      await finalizeLedger('failed')
      throw createErr
    }

    // R16 P6 (MAIN parity): finalize after every leg (see batch leg above).
    const { changelogWriteFailed, relationsSyncFailed } = await recordRollbackChange(db, entryId, updated, versionId, tenantId, now)

    scheduleDeferredWork(
      undefined,
      retentionService.enforceRetention(db, entryId, {}, tenantScope),
      'version_retention'
    )

    await invalidateAfterRollback(db, cacheCtx, updated, entryId, cacheCtx?.deferredSource)
    scheduleRollbackIndexRefresh(db, cacheCtx, updated, tenantId)

    // R23 P2-03: sequential leg parity.
    if (entry?.status === 'published') {
      const stillReferenced = new Set(collectAssetIdsFromEntryData(updated.data))
      const removedTags = collectAssetIdsFromEntryData(entry.data)
        .filter((assetId) => !stillReferenced.has(assetId))
        .map((assetId) => `t:${tenantScope?.trim() || 'global'}:a:${assetId}`)
      for (let i = 0; i < removedTags.length; i += 100) {
        scheduleDeferredWork(
          cacheCtx?.deferredSource,
          cdnPurgeService.purgeCloudflareCacheTags(cacheCtx?.env, removedTags.slice(i, i + 100)),
          'asset_cache_purge_edited'
        )
      }
    }
    await finalizeLedger('success', { newVersionId: newVersion.id, entryId, entry: updated })

    return {
      success: true,
      data: {
        entry: updated,
        newVersion,
        ...(changelogWriteFailed ? { changelogWriteFailed: true } : {}),
        ...(relationsSyncFailed ? { relationsSyncFailed: true } : {}),
      },
    }
  },
}
