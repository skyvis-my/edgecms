import { and, eq, sql } from 'drizzle-orm'
import { collections, entries, entryVersions } from '@/database/schema'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { collectionsRepository, type CollectionRow } from '@/collections/collections.repository'
import {
  entriesService,
  validateEntryFieldData,
  validateLocalizedFields,
  syncEntryRelationRows,
  validateEntryMediaAssets,
  validateEntryRelationTargets,
  entryDataExceedsLimit,
} from '@/entries/entries.service'
import { collectAssetIdsFromEntryData } from '@/entries/publishing-effects'
import { projectEntryDataWithSchema } from '@/entries/schema-projection'
import type { EntryRow } from '@/entries/entries.repository'
import { ragService } from '@/ai/rag.service'
import { scheduleDeferredWork } from '../deferred-work'
import type { AuditEntry, CommandContext, CommandHandler } from '../engine'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { entryStatuses, isCommandLifecycleStatus, isEntryStatus } from '@/shared/schemas/entry'
import type { ServiceResult } from '@/shared/types/result'
import { retentionService } from '@/versioning/retention.service'
import { logger } from '@/observability/logger'
import { ftsService } from '@/search/fts.service'
import { cancelDurableSchedule } from './scheduling-handlers'

function committedEntryStatus(
  after: Record<string, unknown> | null | undefined,
  before: Record<string, unknown> | null | undefined,
  requestedStatus?: string
): string | undefined {
  if (typeof after?.status === 'string') return after.status
  if (typeof requestedStatus === 'string') return requestedStatus
  return typeof before?.status === 'string' ? before.status : undefined
}

/**
 * Ticket 5c (MAIN parity): a data edit on a still-published row must refresh
 * its vector — without this the index keeps serving pre-edit text for
 * content that is still public. Removal on unpublish/delete is wired at
 * those handlers; every leg is an idempotent deferred delete/index.
 */
function scheduleRagReindexIfPublished(
  ctx: CommandContext,
  entryId: string,
  after: Record<string, unknown> | null | undefined,
  before: Record<string, unknown> | null | undefined,
  requestedStatus?: string
): void {
  if (committedEntryStatus(after, before, requestedStatus) !== 'published') return
  // Transaction-wide dedupe: subs sharing this ctx must not re-embed the
  // same entry per sub.
  if (ctx.ragReindexScheduledIds?.has(entryId)) return
  ;(ctx.ragReindexScheduledIds ??= new Set()).add(entryId)
  scheduleDeferredWork(
    ctx,
    ragService.indexPublishedEntry(ctx.db, ctx.env, entryId, ctx.tenantScope),
    'rag_reindex_after_update'
  )
}

/**
 * Bulk form: one deferred job, deduped, sequential (N parallel AI
 * subrequests out of one waitUntil is not absorbable), capped at the bulk
 * id bound the handlers already enforce.
 */
function scheduleBulkRagSync(
  ctx: CommandContext,
  publishedEntryIds: Iterable<string>,
  unpublishedEntryIds: Iterable<string>
): void {
  const scheduled = (ctx.ragReindexScheduledIds ??= new Set())
  const freshPublished = [...new Set(publishedEntryIds)].filter((id) => !scheduled.has(id))
  const published = freshPublished.slice(0, 100)
  // R21 P2-08 (MAIN parity): mark only ACTUALLY scheduled ids — truncated
  // ids previously entered the set and were never retried in this ctx.
  for (const id of published) scheduled.add(id)
  if (freshPublished.length > published.length) {
    logger.warn('bulk_rag_reindex_capped', {
      requested: freshPublished.length,
      scheduled: published.length,
      skipped: freshPublished.length - published.length,
      limit: 100,
    })
  }
  const unpublishedAll = [...new Set(unpublishedEntryIds)]
  const unpublished = unpublishedAll.slice(0, 100)
  if (unpublishedAll.length > unpublished.length) {
    logger.warn('bulk_rag_teardown_capped', {
      requested: unpublishedAll.length,
      scheduled: unpublished.length,
      skipped: unpublishedAll.length - unpublished.length,
      limit: 100,
    })
  }
  if (published.length === 0 && unpublished.length === 0) return
  scheduleDeferredWork(
    ctx,
    unpublished
      .reduce<Promise<unknown>>(
        (chain, entryId) =>
          chain.then(() =>
            ragService.removePublishedEntry(ctx.env, entryId, ctx.tenantScope).catch(() => false)
          ),
        Promise.resolve()
      )
      .then(() =>
        published.reduce<Promise<unknown>>(
          (chain, entryId) =>
            chain.then(() =>
              ragService.indexPublishedEntry(ctx.db, ctx.env, entryId, ctx.tenantScope).catch(() => false)
            ),
          Promise.resolve()
        )
      ),
    'rag_sync_after_bulk_update'
  )
}

/** R6 P2 (MAIN parity, fork-adapted): fork FTS is published-only
 * (entries_fts has no status column), mirroring entries.service's
 * scheduleFtsSync: published rows sync, everything else removes. */
function scheduleFtsSync(
  ctx: CommandContext,
  row: Pick<EntryRow, 'id' | 'collectionId' | 'status' | 'data' | 'slug'>
): void {
  const promise =
    row.status === 'published'
      ? ftsService.syncPublishedEntry(ctx.db, {
          id: row.id,
          tenantId: ctx.tenantScope ?? undefined,
          collectionId: row.collectionId,
          data: row.data,
          slug: row.slug,
        })
      : ftsService.removeEntry(ctx.db, row.id, ctx.tenantScope ?? undefined)
  scheduleDeferredWork(ctx, promise, 'fts_indexing')
}

/** Bulk form: sequential, deduped, capped at the bulk bound (100). */
function scheduleBulkFtsSync(ctx: CommandContext, entryIds: Iterable<string>): void {
  const unique = [...new Set(entryIds)].filter(
    (id): id is string => typeof id === 'string' && id.length > 0
  )
  if (unique.length === 0) return
  const targets = unique.slice(0, 100)
  if (unique.length > targets.length) {
    logger.warn('bulk_fts_sync_capped', {
      requested: unique.length,
      scheduled: targets.length,
      skipped: unique.length - targets.length,
      limit: 100,
    })
  }
  scheduleDeferredWork(
    ctx,
    targets.reduce(
      (chain, entryId) =>
        chain.then(async () => {
          const found = await entriesService
            .findById(ctx.db, entryId, ctx.tenantScope)
            .catch(() => null)
          if (!found?.success) return false
          const row = found.data as EntryRow
          return row.status === 'published'
            ? ftsService.syncPublishedEntry(ctx.db, {
                id: row.id,
                tenantId: ctx.tenantScope ?? undefined,
                collectionId: row.collectionId,
                data: row.data,
                slug: row.slug,
              })
            : ftsService.removeEntry(ctx.db, row.id, ctx.tenantScope ?? undefined)
        }),
      Promise.resolve() as Promise<unknown>
    ),
    'fts_indexing_after_bulk_update'
  )
}

function lifecycleCommandError(targetStatus: string, beforeStatus?: string) {
  const command =
    targetStatus === 'scheduled'
      ? 'schedulePublish'
      : targetStatus === 'published'
        ? 'publishNow'
        : beforeStatus === 'scheduled'
          ? 'cancelSchedule'
          : 'unpublishNow'
  return {
    code: 'INVALID_STATUS_TRANSITION',
    message: `Use ${command} for ${targetStatus} lifecycle changes.`,
  }
}

function isBlockedLifecycleStatusChange(targetStatus: string, beforeStatus: string): boolean {
  return (
    targetStatus !== beforeStatus &&
    (isCommandLifecycleStatus(targetStatus) || isCommandLifecycleStatus(beforeStatus))
  )
}

export const handleCreateEntry: CommandHandler = async (ctx, payload) => {
  const { collectionId, slug, status, data } = payload as {
    collectionId: string
    slug?: string
    status?: string
    data: Record<string, unknown>
  }

  // Ticket 8: create-as-published is a supported command shape (engine
  // emits entry.created + entry.published, RAG indexes). Only
  // create-as-scheduled stays forbidden — scheduling must arm intent+DO via
  // schedulePublish.
  if (status === 'scheduled') {
    return { success: false, error: lifecycleCommandError(status) }
  }

  const result = await entriesService.create(
    ctx.db,
    { collectionId, slug, status, data },
    ctx.actor.userId,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  ctx.cachedEntry = result.data as EntryRow

  // Ticket 42 (W5-17 P2-1): create-as-published must index. This path
  // previously returned without scheduling even though the comment
  // claimed RAG indexes; the entry stayed invisible to semantic search
  // until a later edit.
  scheduleRagReindexIfPublished(
    ctx,
    result.data.id,
    result.data as unknown as Record<string, unknown>,
    null,
    status
  )
  scheduleFtsSync(ctx, result.data as EntryRow)

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: result.data.id,
        action: 'create',
        changes: result.data as unknown as Record<string, unknown>,
      },
    ],
  }
}

export const handleUpdateEntry: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId, slug, status, data } = payload as {
    entryId: string
    slug?: string
    status?: string
    data?: Record<string, unknown>
  }

  const cachedBefore =
    ctx.cachedEntry && (ctx.cachedEntry as EntryRow).id === entryId
      ? (ctx.cachedEntry as unknown as Record<string, unknown>)
      : null
  const beforeResult = cachedBefore
    ? { success: true as const, data: ctx.cachedEntry as EntryRow }
    : await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  const before = beforeResult.success
    ? (beforeResult.data as unknown as Record<string, unknown>)
    : null

  if (status !== undefined) {
    if (!beforeResult.success) {
      return { success: false, error: beforeResult.error }
    }

    const beforeStatus = String(beforeResult.data.status)
    if (isBlockedLifecycleStatusChange(status, beforeStatus)) {
      return { success: false, error: lifecycleCommandError(status, beforeStatus) }
    }
  }

  const result = await entriesService.update(
    ctx.db,
    entryId,
    { slug, status, data },
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // The service cleared publishAt/unpublishAt when this status change
  // superseded an armed schedule; de-arm the DO like the REST controller
  // does, and flag schedulerSyncRequired if the cancel could not complete.
  // R28 P3 (A89, MAIN parity): pre-capture from the loaded snapshot too —
  // the post-update flag alone misses batch-path results.
  // R33 P2 (#10): MAIN service predicate — only a status CHANGE away from
  // 'scheduled' supersedes; data-only edits keep armed schedules.
  const afterStatus = (result.data as { status?: string }).status
  const supersedesSchedule =
    (afterStatus !== undefined &&
      afterStatus !== before?.status &&
      afterStatus !== 'scheduled' &&
      (before?.status === 'scheduled' ||
        typeof before?.publishAt === 'string' ||
        typeof before?.unpublishAt === 'string')) ||
    (result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded === true
  let schedulerSyncRequired = false
  if (supersedesSchedule) {
    schedulerSyncRequired = await cancelDurableSchedule(ctx, entryId)
  }

  ctx.cachedEntry = result.data as EntryRow
  // R42 PE-166: retention is scheduled by entriesService; the handler
  // duplicate (extra full pass per write) is removed.
  scheduleRagReindexIfPublished(
    ctx,
    entryId,
    result.data as unknown as Record<string, unknown>,
    before,
    status
  )
  scheduleFtsSync(ctx, result.data as EntryRow)

  // R22 P2-01: published -> published edit purges removed assets (MAIN parity).
  const updatedRow = result.data as unknown as Record<string, unknown>
  if (before?.status === 'published' && updatedRow?.status === 'published') {
    const stillReferenced = new Set(collectAssetIdsFromEntryData(updatedRow.data))
    const removedTags = collectAssetIdsFromEntryData(before.data)
      .filter((assetId) => !stillReferenced.has(assetId))
      .map((assetId) => `t:${ctx.tenantScope?.trim() || 'global'}:a:${assetId}`)
    for (let i = 0; i < removedTags.length; i += 100) {
      scheduleDeferredWork(
        ctx,
        cdnPurgeService.purgeCloudflareCacheTags(ctx.env, removedTags.slice(i, i + 100)),
        'asset_cache_purge_edited'
      )
    }
  }

  return {
    success: true,
    data: {
      ...(result.data as unknown as Record<string, unknown>),
      ...(schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'update',
        changes: result.data as unknown as Record<string, unknown>,
      },
    ],
  }
}

export const handleDeleteEntry: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  // R26 #19: pre-capture failure must neither abort the delete (was
  // unguarded) nor pass silently — log loud, purge opportunistic.
  const beforeResult = await entriesService
    .findById(ctx.db, entryId, ctx.tenantScope)
    .catch((err) => {
      logger.error('delete_entry_precapture_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
      return { success: false as const, error: { code: 'NOT_FOUND', message: 'precapture failed' } }
    })
  const result = await entriesService.deleteById(ctx.db, entryId, ctx.tenantScope)

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // Ticket 5c: tear down the vector with the row (idempotent; tenantScope
  // explicit because the row is gone). Deferred so a Vectorize outage can
  // never fail the committed delete.
  scheduleDeferredWork(
    ctx,
    ragService.removePublishedEntry(ctx.env, entryId, ctx.tenantScope),
    'rag_vector_teardown'
  )

  // R6 P2 (MAIN parity): same teardown for the lexical index.
  scheduleDeferredWork(
    ctx,
    ftsService.removeEntry(ctx.db, entryId, ctx.tenantScope ?? undefined),
    'fts_index_teardown'
  )

  // R6 P1 (MAIN parity): purge immutable asset edge copies on retract.
  const assetTags = collectAssetIdsFromEntryData((beforeResult.success && beforeResult.data.status === 'published' ? beforeResult.data.data : undefined))
    .map((assetId) => `t:${ctx.tenantScope?.trim() || 'global'}:a:${assetId}`)
  // R23 P3-01: chunked like the effects leg (was slice(0,100) tail-unsafe).
  for (let i = 0; i < assetTags.length; i += 100) {
    scheduleDeferredWork(
      ctx,
      cdnPurgeService.purgeCloudflareCacheTags(ctx.env, assetTags.slice(i, i + 100)),
      'asset_cache_purge_retract'
    )
  }

  if (ctx.cachedEntry && (ctx.cachedEntry as EntryRow).id === entryId) {
    ctx.cachedEntry = null
  }

  // De-arm any pending schedule so the DO does not fire for a deleted entry.
  // R18 P2-14 (MAIN parity): an unconfirmed cancel surfaces as
  // schedulerSyncRequired instead of reading as a plain success.
  let schedulerSyncRequired = false
  if (beforeResult.success) {
    const before = beforeResult.data
    if (
      before.status === 'scheduled' ||
      typeof before.publishAt === 'string' ||
      typeof before.unpublishAt === 'string'
    ) {
      schedulerSyncRequired = await cancelDurableSchedule(ctx, entryId)
    }
  }

  return {
    success: true,
    data: {
      ...(result.data as unknown as Record<string, unknown>),
      ...(schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'delete',
      },
    ],
  }
}

type BulkUpdates = {
  status?: string
  data?: Record<string, unknown>
  publishAt?: string | null
  unpublishAt?: string | null
}

type BulkFailure = { entryId: string; error: { code: string; message: string } }

type BulkOutcome = {
  results: Record<string, unknown>[]
  auditEntries: AuditEntry[]
  errors: BulkFailure[]
  publishedEntryIds: string[]
  unpublishedEntryIds: string[]
  // R18 P2-14 (MAIN parity): set when any superseded cancel could not be
  // confirmed; surfaced on the bulk result instead of swallowed.
  schedulerSyncRequired: boolean
}

function bulkIdsError(entryIds: string[]): { code: string; message: string } | null {
  if (!Array.isArray(entryIds) || entryIds.length === 0) {
    return { code: 'BAD_REQUEST', message: 'entryIds must be a non-empty array' }
  }
  if (entryIds.length > 100) {
    return { code: 'BAD_REQUEST', message: 'entryIds exceeds maximum of 100' }
  }
  return null
}

async function prefetchBulkEntries(
  ctx: CommandContext,
  entryIds: string[]
): Promise<Map<string, EntryRow> | null> {
  if (typeof (entriesService as unknown as { findByIds?: unknown }).findByIds !== 'function') {
    return null
  }
  try {
    const batchResult = await entriesService.findByIds(ctx.db, entryIds, ctx.tenantScope)
    if (!batchResult.success) return null
    return new Map(batchResult.data.map((e) => [e.id, e as EntryRow]))
  } catch {
    return null
  }
}

async function loadBulkEntryBefore(
  ctx: CommandContext,
  prefetched: Map<string, EntryRow> | null,
  entryId: string
): Promise<ServiceResult<EntryRow>> {
  const hit = prefetched?.get(entryId)
  if (hit) return { success: true, data: hit }
  return entriesService.findById(ctx.db, entryId, ctx.tenantScope)
}

async function findBulkStatusBlocker(
  ctx: CommandContext,
  prefetched: Map<string, EntryRow> | null,
  entryIds: string[],
  targetStatus: string
): Promise<{ code: string; message: string } | null> {
  for (const entryId of entryIds) {
    const beforeResult = await loadBulkEntryBefore(ctx, prefetched, entryId)
    if (!beforeResult.success) return beforeResult.error
    const beforeStatus = String(beforeResult.data.status)
    if (isBlockedLifecycleStatusChange(targetStatus, beforeStatus)) {
      return lifecycleCommandError(targetStatus, beforeStatus)
    }
    // R28 P2 (A8, MAIN parity): same-status is a data edit; any real change
    // must pass the lifecycle state machine.
    if (targetStatus !== beforeStatus) {
      const transition = validateTransition(beforeStatus, targetStatus)
      if (!transition.valid) {
        return { code: 'INVALID_STATUS_TRANSITION', message: transition.error }
      }
    }
  }
  return null
}

function canRunBulkBatch(
  ctx: CommandContext,
  prefetched: Map<string, EntryRow> | null,
  updates: BulkUpdates
): prefetched is Map<string, EntryRow> {
  return (
    prefetched !== null &&
    typeof (ctx.db as unknown as { batch?: unknown }).batch === 'function' &&
    (updates as { slug?: string }).slug === undefined
  )
}

function collectBulkTargets(
  prefetched: Map<string, EntryRow>,
  entryIds: string[],
  outcome: BulkOutcome
): EntryRow[] {
  const targets: EntryRow[] = []
  for (const entryId of entryIds) {
    const row = prefetched.get(entryId)
    if (row) {
      targets.push(row)
    } else {
      outcome.errors.push({
        entryId,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      })
    }
  }
  return targets
}

function bulkRowScheduleSuperseded(updates: BulkUpdates, row: EntryRow): boolean {
  return (
    updates.status !== undefined &&
    updates.status !== row.status &&
    updates.status !== 'scheduled' &&
    (row.status === 'scheduled' ||
      typeof row.publishAt === 'string' ||
      typeof row.unpublishAt === 'string')
  )
}

function buildBulkSetClause(updates: BulkUpdates): BulkUpdates {
  const clause: BulkUpdates = {}
  if (updates.status !== undefined) clause.status = updates.status
  if (updates.data !== undefined) clause.data = updates.data
  return clause
}

function mergeBulkPatchData(
  existingData: unknown,
  patch: Record<string, unknown>,
  localizableNames?: string[]
): Record<string, unknown> {
  const merged = {
    ...((existingData as Record<string, unknown> | null) ?? {}),
    ...patch,
  }
  // R37 P2-6: deep-merge locale maps so partial-locale bulk patches keep
  // sibling translations (service update does the same merge).
  if (localizableNames) {
    for (const name of localizableNames) {
      const existingValue = (existingData as Record<string, unknown> | null)?.[name]
      const patchValue = patch[name]
      if (
        existingValue &&
        typeof existingValue === 'object' &&
        !Array.isArray(existingValue) &&
        patchValue &&
        typeof patchValue === 'object' &&
        !Array.isArray(patchValue)
      ) {
        merged[name] = {
          ...(existingValue as Record<string, unknown>),
          ...(patchValue as Record<string, unknown>),
        }
      }
    }
  }
  return merged
}

function buildBulkUpdateStatements(
  ctx: CommandContext,
  rows: EntryRow[],
  setClause: BulkUpdates,
  now: string,
  snapshotIds: Map<string, string>,
  localizableNamesByCollection?: Map<string, string[]>,
  collectionsById?: Map<string, CollectionRow>,
  errors?: BulkFailure[],
  statementOffsetByRowId?: Map<string, number>,
  oversizeRowIds?: Set<string>
) {
  // R43 PE-197: oversize rows contribute zero statements; callers index
  // settled results by per-row statement offset, never chunk position.
  let acceptedRows = 0
  return rows.flatMap((row) => {
    const snapshotId = crypto.randomUUID()
    snapshotIds.set(row.id, snapshotId)
    // R36 P2-4: bulk data is a top-level patch merged per row.
    // R41 PE-60: project the merged row (renamedFrom/defaultValue fill)
    // per collection, mirroring entriesService.update — UPDATE and its
    // version snapshot below both persist mergedRowData.
    const mergedRowData =
      setClause.data !== undefined
        ? projectEntryDataWithSchema(
            mergeBulkPatchData(
              row.data,
              setClause.data,
              localizableNamesByCollection?.get(row.collectionId)
            ),
            collectionsById?.get(row.collectionId)?.fields ?? []
          )
        : undefined
    // R42 PE-163: raw-patch gate misses merge-inflated rows — fail per entry.
    if (mergedRowData !== undefined && entryDataExceedsLimit(mergedRowData)) {
      oversizeRowIds?.add(row.id)
      errors?.push({
        entryId: row.id,
        error: { code: 'BAD_REQUEST', message: 'Entry data exceeds size limit (1 MiB)' },
      })
      return []
    }
    statementOffsetByRowId?.set(row.id, acceptedRows * 2)
    acceptedRows++
    return [
    ctx.db
      .update(entries)
      .set({
        ...setClause,
        ...(mergedRowData !== undefined ? { data: mergedRowData } : {}),
        ...(bulkRowScheduleSuperseded(setClause, row)
          ? { publishAt: null, unpublishAt: null }
          : {}),
        version: row.version + 1,
        updatedAt: now,
      })
      // P2-4/P3-7: CAS on the prefetched version (and status when this bulk
      // writes one) plus the single-statement tenant EXISTS predicate; a
      // concurrent writer makes this leg match 0 rows instead of double-apply.
      .where(
        and(
          eq(entries.id, row.id),
          eq(entries.version, row.version),
          ...(setClause.status !== undefined ? [eq(entries.status, row.status)] : []),
          ...(ctx.tenantScope !== undefined
            ? [
                sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${ctx.tenantScope})`,
              ]
            : [])
        )
      )
      .returning(),
    ctx.db
      .insert(entryVersions)
      .values({
        id: snapshotId,
        entryId: row.id,
        // NOTE: entry_versions.tenant_id column does not exist in PUBLIC
        // schema yet (owner-gated migration, cf. P39) — scope labeling
        // lands with that column; version/data parity below is schema-free.
        // Label with the version the DATABASE wrote (same batch), never the
        // pre-update version — a plain insert at V collides with the
        // existing V snapshot and threw the whole chunk into silent fallback.
        version: sql`(SELECT ${entries.version} FROM ${entries} WHERE ${entries.id} = ${row.id})` as unknown as number,
        // R42 PE-162: snapshot the row AS WRITTEN in this batch (a
        // concurrent writer must not be clobbered by stale-load data).
        data: sql`(SELECT ${entries.data} FROM ${entries} WHERE ${entries.id} = ${row.id})` as unknown as Record<string, unknown>,
        createdBy: ctx.actor.userId ?? null,
        createdAt: now,
      })
      .onConflictDoNothing({ target: [entryVersions.entryId, entryVersions.version] })
      .returning(),
    ]
  })
}

function recordBulkSuccess(
  ctx: CommandContext,
  outcome: BulkOutcome,
  entryId: string,
  data: EntryRow,
  cacheAsLatest = false
): void {
  outcome.results.push(data as unknown as Record<string, unknown>)
  outcome.auditEntries.push({
    entityType: 'entry',
    entityId: entryId,
    action: 'update',
    changes: data as unknown as Record<string, unknown>,
  })
  if (cacheAsLatest) ctx.cachedEntry = data
  if ((data as unknown as Record<string, unknown>).status === 'published') {
    outcome.publishedEntryIds.push(entryId)
  }
  // R42 PE-166: retention is scheduled by entriesService; the handler
  // duplicate (extra full pass per write) is removed.
}

async function recordBulkBatchSettled(
  ctx: CommandContext,
  outcome: BulkOutcome,
  chunk: EntryRow[],
  settled: EntryRow[][],
  updates: BulkUpdates,
  snapshotIds: Map<string, string>,
  statementOffsetByRowId: Map<string, number>,
  oversizeRowIds: Set<string>
): Promise<string[]> {
  const supersededEntryIds: string[] = []
  for (const [idx, row] of chunk.entries()) {
    if (oversizeRowIds.has(row.id)) continue // R43 PE-197: build already recorded the error
    const statementOffset = statementOffsetByRowId.get(row.id)
    const updated = statementOffset !== undefined ? settled[statementOffset]?.[0] : undefined
    if (!updated) {
      // CAS miss: remove any snapshot this call inserted for a write that
      // did not land (MAIN parity), then report honestly.
      const orphan = snapshotIds.get(row.id)
      if (orphan) {
        await ctx.db
          .delete(entryVersions)
          .where(eq(entryVersions.id, orphan))
          .catch(() => undefined)
      }
      // R28 P3 (A34, MAIN parity): a CAS miss on a still-existing row is a
      // version conflict, not a missing entry — re-read to tell them apart.
      const stillThere = await entriesService
        .findById(ctx.db, row.id, ctx.tenantScope)
        .catch(() => null)
      outcome.errors.push({
        entryId: row.id,
        error:
          stillThere?.success
            ? {
                code: 'VERSION_CONFLICT',
                message: `Entry '${row.id}' was modified concurrently; retry with the latest version`,
              }
            : { code: 'NOT_FOUND', message: `Entry '${row.id}' not found` },
      })
      continue
    }
    recordBulkSuccess(ctx, outcome, row.id, updated, idx === 0)
    if (bulkRowScheduleSuperseded(updates, row)) supersededEntryIds.push(row.id)
  }
  return supersededEntryIds
}

async function updateBulkRows(
  ctx: CommandContext,
  outcome: BulkOutcome,
  entryIds: string[],
  updates: BulkUpdates
): Promise<void> {
  for (const entryId of entryIds) {
    const result = await entriesService.update(
      ctx.db,
      entryId,
      // R37 P2-5: clone per entry — the service previously mutated
      // input.data, contaminating entry N+1 with entry N's merged blob.
      { ...updates, data: updates.data ? { ...updates.data } : updates.data },
      ctx.actor.userId,
      undefined,
      ctx.tenantScope
    )
    if (result.success) {
      recordBulkSuccess(ctx, outcome, entryId, result.data)
      if ((result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
        if (await cancelDurableSchedule(ctx, entryId)) outcome.schedulerSyncRequired = true
      }
    } else {
      outcome.errors.push({ entryId, error: result.error })
    }
  }
}

async function runBulkBatchUpdate(
  ctx: CommandContext,
  outcome: BulkOutcome,
  prefetched: Map<string, EntryRow>,
  entryIds: string[],
  updates: BulkUpdates,
  localizableNamesByCollection?: Map<string, string[]>,
  collectionsById?: Map<string, CollectionRow>
): Promise<void> {
  const targets = collectBulkTargets(prefetched, entryIds, outcome)
  const now = new Date().toISOString()
  const setClause = buildBulkSetClause(updates)
  const chunkEntries = 25
  for (let i = 0; i < targets.length; i += chunkEntries) {
    const chunk = targets.slice(i, i + chunkEntries)
    const snapshotIds = new Map<string, string>()
    const statementOffsetByRowId = new Map<string, number>()
    const oversizeRowIds = new Set<string>()
    const statements = buildBulkUpdateStatements(ctx, chunk, setClause, now, snapshotIds, localizableNamesByCollection, collectionsById, outcome.errors, statementOffsetByRowId, oversizeRowIds) // R42 PE-163, R43 PE-197
    let supersededEntryIds: string[] = []
    try {
      const settled = (await (ctx.db as any).batch(statements)) as unknown as EntryRow[][]
      supersededEntryIds = await recordBulkBatchSettled(ctx, outcome, chunk, settled, updates, snapshotIds, statementOffsetByRowId, oversizeRowIds)
      // R8 P1#3 (MAIN parity): batched leg bypasses entriesService.update.
      if (updates.data !== undefined) {
        const collectionCache = new Map<string, Awaited<ReturnType<typeof collectionsRepository.findById>>>()
        for (const row of chunk) {
          if (oversizeRowIds.has(row.id)) continue // R43 PE-197
          const statementOffset = statementOffsetByRowId.get(row.id)
          const updated =
            statementOffset !== undefined
              ? (settled[statementOffset] as EntryRow[] | undefined)?.[0]
              : undefined
          if (!updated) continue
          if (!collectionCache.has(row.collectionId)) {
            collectionCache.set(
              row.collectionId,
              await collectionsRepository.findById(ctx.db, row.collectionId, ctx.tenantScope).catch(() => undefined)
            )
          }
          const rowCollection = collectionCache.get(row.collectionId)
          if (rowCollection) {
            // R42 PE-136: catch per row — a sync throw reaching the batch
            // catch below would re-drive the whole chunk via
            // updateBulkRows and double-apply rows already committed.
            try {
              await syncEntryRelationRows(
                ctx.db,
                rowCollection,
                row.id,
                updated.data as Record<string, unknown>,
                ctx.tenantScope
              )
            } catch (syncErr) {
              outcome.errors.push({
                entryId: row.id,
                error: {
                  code: 'RELATION_SYNC_FAILED',
                  message: syncErr instanceof Error ? syncErr.message : String(syncErr),
                },
              })
            }
          }
        }
      }
    } catch (batchErr) {
      // R16 P7 (MAIN parity): never fall back silently — a hidden 2N
      // sequential rewrite masked the snapshot collision defect for rounds.
      logger.warn('bulk_update_batch_fallback', {
        chunkSize: chunk.length,
        error: batchErr instanceof Error ? batchErr.message : String(batchErr),
      })
      await updateBulkRows(
        ctx,
        outcome,
        chunk.filter((row) => !oversizeRowIds.has(row.id)).map((row) => row.id),
        updates
      )
    }
    for (const entryId of supersededEntryIds) {
      if (await cancelDurableSchedule(ctx, entryId)) outcome.schedulerSyncRequired = true
    }
  }
  if (outcome.results.length === 0 && outcome.errors.length === 0) {
    for (const entryId of entryIds) {
      outcome.errors.push({
        entryId,
        error: { code: 'BULK_UPDATE_FAILED', message: 'Batch update returned no rows' },
      })
    }
  }
}

export const handleBulkUpdate: CommandHandler = async (ctx, payload) => {
  const { entryIds: rawEntryIds, updates: rawUpdates } = payload as { entryIds: string[]; updates: BulkUpdates }
  // R26 #18: dedupe ids (MAIN queued-set parity) — a duplicate queues a
  // second CAS on the same version and errors spuriously.
  // R28 P2 (A12): guard before dedupe — a non-array payload threw a raw
      // TypeError (INTERNAL) instead of the BAD_REQUEST the cap check returns.
      const entryIds = Array.isArray(rawEntryIds) ? [...new Set(rawEntryIds)] : rawEntryIds
  // Whitelist once (W5-08 P3, MAIN parity): only status/data may ride a
  // bulk update; extra publishAt/unpublishAt would be stored by the
  // sequential leg with no intent/DO arm.
  const updates: BulkUpdates = {
    ...(rawUpdates?.status !== undefined ? { status: rawUpdates.status } : {}),
    ...(rawUpdates?.data !== undefined ? { data: rawUpdates.data } : {}),
  }

  const invalidIds = bulkIdsError(entryIds)
  if (invalidIds) {
    return { success: false, error: invalidIds }
  }

  if (updates.data !== undefined && entryDataExceedsLimit(updates.data)) {
    return {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'Entry data exceeds size limit (1 MiB)' },
    }
  }


  const outcome: BulkOutcome = { results: [], auditEntries: [], errors: [], publishedEntryIds: [], unpublishedEntryIds: [], schedulerSyncRequired: false }
  const prefetched = await prefetchBulkEntries(ctx, entryIds)

  // R25 A06: snapshot PRE-write rows for ids the batch prefetch missed.
  // Reading them after the writes (the R24 fallback) returns post-write
  // rows, so the removed-asset purge compared a row against itself.
  const beforeRows = new Map<string, EntryRow>(prefetched ?? [])
  if (updates.data !== undefined) {
    for (const entryId of entryIds) {
      if (!beforeRows.has(entryId)) {
        const beforeResult = await loadBulkEntryBefore(ctx, prefetched, entryId)
        if (beforeResult.success) beforeRows.set(entryId, beforeResult.data)
      }
    }
  }

  // R28 P2 (A8, MAIN parity): validate the status payload once before any
  // leg runs — the batched leg writes verbatim, so an out-of-enum or
  // illegal transition must be rejected here, not stored.
  if (updates.status !== undefined && !isEntryStatus(updates.status)) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Invalid status '${updates.status}'. Valid values: ${entryStatuses.join(', ')}`,
      },
    }
  }

  if (updates.status !== undefined) {
    const blocker = await findBulkStatusBlocker(ctx, prefetched, entryIds, updates.status)
    if (blocker) {
      return { success: false, error: blocker }
    }
  }

  // R8 P1#3 (MAIN parity): batched leg writes data verbatim — validate
  // relation targets per collection before either leg runs.
  // R37 P2-6: localizable field names per collection for the batched merge.
  const localizableNamesByCollection = new Map<string, string[]>()
  const bulkCollectionsById = new Map<string, Awaited<ReturnType<typeof collectionsRepository.findByIds>>[number]>()
  if (prefetched && (updates.data !== undefined || updates.status === 'published' || updates.status === 'scheduled')) {
    const collectionIds: string[] = []
    for (const entryId of entryIds) {
      const row = prefetched.get(entryId)
      if (row && !collectionIds.includes(row.collectionId)) collectionIds.push(row.collectionId)
    }
    if (collectionIds.length > 0) {
      const found = await collectionsRepository.findByIds(ctx.db, collectionIds, ctx.tenantScope)
      for (const collection of found) {
        bulkCollectionsById.set(collection.id, collection)
        localizableNamesByCollection.set(
          collection.id,
          collection.fields.filter((f) => f.localizable).map((f) => f.name)
        )
      }
      if (updates.data !== undefined) {
        for (const collection of found) {
          // R29 P2 (A5, MAIN parity): batched leg writes data verbatim —
          // locale + field-type validation must run before either leg.
          const localeValidation = validateLocalizedFields(
            updates.data,
            collection.fields,
            collection.supportedLocales
          )
          if (!localeValidation.valid) {
            return { success: false, error: { code: 'VALIDATION_ERROR', message: localeValidation.error } }
          }
          const fieldValidation = validateEntryFieldData(updates.data, collection.fields, false)
          if (!fieldValidation.valid) {
            return { success: false, error: { code: 'VALIDATION_ERROR', message: fieldValidation.error } }
          }
          const relationError = await validateEntryRelationTargets(
            ctx.db,
            collection,
            updates.data,
            ctx.tenantScope
          )
          if (relationError) {
            return { success: false, error: { code: 'VALIDATION_ERROR', message: relationError } }
          }
          // R41 PE-111: batched leg writes the patch verbatim — enforce
          // media accept/maxSize here like the sequential service path.
          const mediaError = await validateEntryMediaAssets(
            ctx.db,
            collection,
            updates.data,
            ctx.tenantScope
          )
          if (mediaError) {
            return { success: false, error: { code: 'VALIDATION_ERROR', message: mediaError } }
          }
        }
      }
    }
    // R38 P2 (bulk batched leg): entering published/scheduled runs the
    // full merged-row gate entriesService.update applies — required
    // fields plus relation targets — before either leg writes.
    if (updates.status === 'published' || updates.status === 'scheduled') {
      for (const entryId of entryIds) {
        const row = prefetched.get(entryId)
        if (!row || row.status === updates.status) continue
        const rowCollection = bulkCollectionsById.get(row.collectionId)
        if (!rowCollection) continue
        // R41 PE-60: project merged row before the publish/schedule gate.
        const mergedRow = projectEntryDataWithSchema(
          mergeBulkPatchData(
            row.data,
            updates.data ?? {},
            localizableNamesByCollection.get(row.collectionId)
          ),
          rowCollection.fields ?? []
        )
        const mergedValidation = validateEntryFieldData(mergedRow, rowCollection.fields, true)
        if (!mergedValidation.valid) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: mergedValidation.error },
          }
        }
        // R43 PE-207: locale shape revalidated on the merged row (parity
        // with the entriesService.update publish leg, PE-164).
        const mergedLocaleValidation = validateLocalizedFields(
          mergedRow,
          rowCollection.fields,
          rowCollection.supportedLocales
        )
        if (!mergedLocaleValidation.valid) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: mergedLocaleValidation.error },
          }
        }
        const mergedRelationError = await validateEntryRelationTargets(
          ctx.db,
          rowCollection,
          mergedRow,
          ctx.tenantScope
        )
        if (mergedRelationError) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: mergedRelationError },
          }
        }
        const mergedMediaError = await validateEntryMediaAssets(
          ctx.db,
          rowCollection,
          mergedRow,
          ctx.tenantScope
        )
        if (mergedMediaError) {
          return {
            success: false,
            error: { code: 'VALIDATION_ERROR', message: mergedMediaError },
          }
        }
      }
    }
  }

  if (canRunBulkBatch(ctx, prefetched, updates)) {
    await runBulkBatchUpdate(ctx, outcome, prefetched, entryIds, updates, localizableNamesByCollection, bulkCollectionsById)
  } else {
    await updateBulkRows(ctx, outcome, entryIds, updates)
  }

  if (outcome.errors.length > 0 && outcome.results.length === 0) {
    return {
      success: false,
      error: {
        code: 'BULK_UPDATE_FAILED',
        message: `All ${outcome.errors.length} updates failed. First error: ${outcome.errors[0]?.error.message}`,
      },
    }
  }

  // Ticket 5c: bulk status moves away from published tear vectors down
  // (idempotent); published/data-only legs reindex via publishedEntryIds.
  if (updates.status !== undefined && updates.status !== 'published') {
    for (const row of outcome.results) outcome.unpublishedEntryIds.push(String(row.id))
  }

  // R23 P2-01: published -> published bulk edits purge removed assets.
  // R24 P3-16/R25 A06: from the pre-write snapshot above, never a
  // post-write read.
  for (const row of outcome.results) {
    const beforeRow = beforeRows.get(String(row.id))
    if (beforeRow?.status === 'published' && row.status === 'published') {
      const stillReferenced = new Set(collectAssetIdsFromEntryData(row.data))
      const removedTags = collectAssetIdsFromEntryData(beforeRow.data)
        .filter((assetId) => !stillReferenced.has(assetId))
        .map((assetId) => `t:${ctx.tenantScope?.trim() || 'global'}:a:${assetId}`)
      for (let i = 0; i < removedTags.length; i += 100) {
        scheduleDeferredWork(
          ctx,
          cdnPurgeService.purgeCloudflareCacheTags(ctx.env, removedTags.slice(i, i + 100)),
          'asset_cache_purge_edited'
        )
      }
    }
  }
  scheduleBulkRagSync(ctx, outcome.publishedEntryIds, outcome.unpublishedEntryIds)
  scheduleBulkFtsSync(ctx, [...outcome.publishedEntryIds, ...outcome.unpublishedEntryIds])

  return {
    success: true,
    data: {
      updated: outcome.results,
      errors: outcome.errors,
      totalUpdated: outcome.results.length,
      totalFailed: outcome.errors.length,
      ...(outcome.schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    auditEntries: outcome.auditEntries,
  }
}

export const handleUpdateSingleton: CommandHandler = async (ctx, payload) => {
  const { collectionId, data } = payload as {
    collectionId: string
    data: Record<string, unknown>
  }

  const listResult = await entriesService.findAll(
    ctx.db,
    { collectionId, page: 1, perPage: 1 },
    ctx.tenantScope
  )
  if (!listResult.success) {
    return { success: false, error: listResult.error }
  }

  const existingEntry = listResult.data.entries[0]

  if (existingEntry) {
    const before = existingEntry as unknown as Record<string, unknown>

    const result = await entriesService.update(
      ctx.db,
      existingEntry.id,
      { data },
      ctx.actor.userId,
      undefined,
      ctx.tenantScope
    )
    if (!result.success) {
      return { success: false, error: result.error }
    }

    ctx.cachedEntry = result.data as EntryRow
  // R42 PE-166: retention is scheduled by entriesService; the handler
  // duplicate (extra full pass per write) is removed.
    scheduleRagReindexIfPublished(
      ctx,
      existingEntry.id,
      result.data as unknown as Record<string, unknown>,
      before,
      undefined
    )
    scheduleFtsSync(ctx, result.data as EntryRow)

    // R23 P2-02: published singleton edit purges removed assets.
    if (
      (before as unknown as Record<string, unknown>)?.status === 'published' &&
      (result.data as unknown as Record<string, unknown>)?.status === 'published'
    ) {
      const stillReferenced = new Set(
        collectAssetIdsFromEntryData((result.data as unknown as Record<string, unknown>).data)
      )
      const removedTags = collectAssetIdsFromEntryData((before as unknown as Record<string, unknown>).data)
        .filter((assetId) => !stillReferenced.has(assetId))
        .map((assetId) => `t:${ctx.tenantScope?.trim() || 'global'}:a:${assetId}`)
      for (let i = 0; i < removedTags.length; i += 100) {
        scheduleDeferredWork(
          ctx,
          cdnPurgeService.purgeCloudflareCacheTags(ctx.env, removedTags.slice(i, i + 100)),
          'asset_cache_purge_edited'
        )
      }
    }


    return {
      success: true,
      data: result.data as unknown as Record<string, unknown>,
      before,
      auditEntries: [
        {
          entityType: 'entry',
          entityId: existingEntry.id,
          action: 'update',
          changes: result.data as unknown as Record<string, unknown>,
        },
      ],
    }
  }

  const result = await entriesService.create(
    ctx.db,
    { collectionId, slug: '__singleton__', data, status: 'draft' },
    ctx.actor.userId,
    ctx.tenantScope
  )
  if (!result.success) {
    const retryList = await entriesService.findAll(
      ctx.db,
      { collectionId, page: 1, perPage: 1 },
      ctx.tenantScope
    )
    const winner = retryList.success ? retryList.data.entries[0] : undefined
    if (winner) {
      const updateResult = await entriesService.update(
        ctx.db,
        winner.id,
        { data },
        ctx.actor.userId,
        undefined,
        ctx.tenantScope
      )
      if (updateResult.success) {
        ctx.cachedEntry = updateResult.data as EntryRow
  // R42 PE-166: retention is scheduled by entriesService; the handler
  // duplicate (extra full pass per write) is removed.
        // Ticket 42 (W5-17 P3-8): the race-winner branch skipped the
        // reindex the main branch performs — a published singleton
        // edited through this path kept its pre-edit embedding.
        scheduleRagReindexIfPublished(
          ctx,
          winner.id,
          updateResult.data as unknown as Record<string, unknown>,
          winner as unknown as Record<string, unknown>,
          undefined
        )
        scheduleFtsSync(ctx, updateResult.data as EntryRow)

        // R23 P2-02: race-branch singleton edit purges removed assets too.
        if (
          (winner as unknown as Record<string, unknown>).status === 'published' &&
          (updateResult.data as unknown as Record<string, unknown>)?.status === 'published'
        ) {
          const stillReferenced = new Set(
            collectAssetIdsFromEntryData(
              (updateResult.data as unknown as Record<string, unknown>).data
            )
          )
          const removedTags = collectAssetIdsFromEntryData(
            (winner as unknown as Record<string, unknown>).data
          )
            .filter((assetId) => !stillReferenced.has(assetId))
            .map((assetId) => `t:${ctx.tenantScope?.trim() || 'global'}:a:${assetId}`)
          for (let i = 0; i < removedTags.length; i += 100) {
            scheduleDeferredWork(
              ctx,
              cdnPurgeService.purgeCloudflareCacheTags(ctx.env, removedTags.slice(i, i + 100)),
              'asset_cache_purge_edited'
            )
          }
        }

        return {
          success: true,
          data: updateResult.data as unknown as Record<string, unknown>,
          before: winner as unknown as Record<string, unknown>,
          auditEntries: [
            {
              entityType: 'entry',
              entityId: winner.id,
              action: 'update',
              changes: updateResult.data as unknown as Record<string, unknown>,
            },
          ],
        }
      }
    }
    return { success: false, error: result.error }
  }

  ctx.cachedEntry = result.data as EntryRow
  scheduleFtsSync(ctx, result.data as EntryRow)

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: result.data.id,
        action: 'create',
        changes: result.data as unknown as Record<string, unknown>,
      },
    ],
  }
}
