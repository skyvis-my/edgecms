import { and, eq, sql } from 'drizzle-orm'
import { collections, entries, entryVersions } from '@/database/schema'
import { entriesService } from '@/entries/entries.service'
import type { EntryRow } from '@/entries/entries.repository'
import { ragService } from '@/ai/rag.service'
import { scheduleDeferredWork } from '../deferred-work'
import type { AuditEntry, CommandContext, CommandHandler } from '../engine'
import { isCommandLifecycleStatus } from '@/shared/schemas/entry'
import type { ServiceResult } from '@/shared/types/result'
import { retentionService } from '@/versioning/retention.service'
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
  for (const id of freshPublished) scheduled.add(id)
  const published = freshPublished.slice(0, 100)
  const unpublished = [...new Set(unpublishedEntryIds)].slice(0, 100)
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
  let schedulerSyncRequired = false
  if ((result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
    schedulerSyncRequired = await cancelDurableSchedule(ctx, entryId)
  }

  ctx.cachedEntry = result.data as EntryRow
  scheduleDeferredWork(
    ctx,
    retentionService.enforceRetention(ctx.db, entryId),
    'version_retention'
  )
  scheduleRagReindexIfPublished(
    ctx,
    entryId,
    result.data as unknown as Record<string, unknown>,
    before,
    status
  )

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

  const beforeResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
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

  if (ctx.cachedEntry && (ctx.cachedEntry as EntryRow).id === entryId) {
    ctx.cachedEntry = null
  }

  // De-arm any pending schedule so the DO does not fire for a deleted entry.
  if (beforeResult.success) {
    const before = beforeResult.data
    if (
      before.status === 'scheduled' ||
      typeof before.publishAt === 'string' ||
      typeof before.unpublishAt === 'string'
    ) {
      await cancelDurableSchedule(ctx, entryId)
    }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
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

function buildBulkUpdateStatements(
  ctx: CommandContext,
  rows: EntryRow[],
  setClause: BulkUpdates,
  now: string
) {
  return rows.flatMap((row) => [
    ctx.db
      .update(entries)
      .set({
        ...setClause,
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
        id: crypto.randomUUID(),
        entryId: row.id,
        version: row.version,
        data: row.data,
        createdBy: ctx.actor.userId ?? null,
        createdAt: now,
      })
      .returning(),
  ])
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
  scheduleDeferredWork(
    ctx,
    retentionService.enforceRetention(ctx.db, entryId),
    'version_retention'
  )
}

function recordBulkBatchSettled(
  ctx: CommandContext,
  outcome: BulkOutcome,
  chunk: EntryRow[],
  settled: EntryRow[][],
  updates: BulkUpdates
): string[] {
  const supersededEntryIds: string[] = []
  chunk.forEach((row, idx) => {
    const updated = settled[idx * 2]?.[0]
    if (!updated) {
      outcome.errors.push({
        entryId: row.id,
        error: { code: 'NOT_FOUND', message: `Entry '${row.id}' not found` },
      })
      return
    }
    recordBulkSuccess(ctx, outcome, row.id, updated, idx === 0)
    if (bulkRowScheduleSuperseded(updates, row)) supersededEntryIds.push(row.id)
  })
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
      updates,
      ctx.actor.userId,
      undefined,
      ctx.tenantScope
    )
    if (result.success) {
      recordBulkSuccess(ctx, outcome, entryId, result.data)
      if ((result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
        await cancelDurableSchedule(ctx, entryId)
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
  updates: BulkUpdates
): Promise<void> {
  const targets = collectBulkTargets(prefetched, entryIds, outcome)
  const now = new Date().toISOString()
  const setClause = buildBulkSetClause(updates)
  const chunkEntries = 25
  for (let i = 0; i < targets.length; i += chunkEntries) {
    const chunk = targets.slice(i, i + chunkEntries)
    const statements = buildBulkUpdateStatements(ctx, chunk, setClause, now)
    let supersededEntryIds: string[] = []
    try {
      const settled = (await (ctx.db as any).batch(statements)) as unknown as EntryRow[][]
      supersededEntryIds = recordBulkBatchSettled(ctx, outcome, chunk, settled, updates)
    } catch {
      await updateBulkRows(
        ctx,
        outcome,
        chunk.map((row) => row.id),
        updates
      )
    }
    for (const entryId of supersededEntryIds) {
      await cancelDurableSchedule(ctx, entryId)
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
  const { entryIds, updates: rawUpdates } = payload as { entryIds: string[]; updates: BulkUpdates }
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

  const outcome: BulkOutcome = { results: [], auditEntries: [], errors: [], publishedEntryIds: [], unpublishedEntryIds: [] }
  const prefetched = await prefetchBulkEntries(ctx, entryIds)

  if (updates.status !== undefined) {
    const blocker = await findBulkStatusBlocker(ctx, prefetched, entryIds, updates.status)
    if (blocker) {
      return { success: false, error: blocker }
    }
  }

  if (canRunBulkBatch(ctx, prefetched, updates)) {
    await runBulkBatchUpdate(ctx, outcome, prefetched, entryIds, updates)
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
  scheduleBulkRagSync(ctx, outcome.publishedEntryIds, outcome.unpublishedEntryIds)

  return {
    success: true,
    data: {
      updated: outcome.results,
      errors: outcome.errors,
      totalUpdated: outcome.results.length,
      totalFailed: outcome.errors.length,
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
    scheduleDeferredWork(
      ctx,
      retentionService.enforceRetention(ctx.db, existingEntry.id),
      'version_retention'
    )
    scheduleRagReindexIfPublished(
      ctx,
      existingEntry.id,
      result.data as unknown as Record<string, unknown>,
      before,
      undefined
    )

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
        scheduleDeferredWork(
          ctx,
          retentionService.enforceRetention(ctx.db, winner.id),
          'version_retention'
        )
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
