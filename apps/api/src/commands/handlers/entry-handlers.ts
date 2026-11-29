import { eq } from 'drizzle-orm'
import { entries, entryVersions } from '@/database/schema'
import { entriesService } from '@/entries/entries.service'
import type { EntryRow } from '@/entries/entries.repository'
import { scheduleDeferredWork } from '../deferred-work'
import type { AuditEntry, CommandContext, CommandHandler } from '../engine'
import { isCommandLifecycleStatus } from '@/shared/schemas/entry'
import type { ServiceResult } from '@/shared/types/result'
import { retentionService } from '@/versioning/retention.service'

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

  if (status !== undefined && isCommandLifecycleStatus(status)) {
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

  ctx.cachedEntry = result.data as EntryRow
  scheduleDeferredWork(
    ctx,
    retentionService.enforceRetention(ctx.db, entryId),
    'version_retention'
  )

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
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

  const result = await entriesService.deleteById(ctx.db, entryId, ctx.tenantScope)

  if (!result.success) {
    return { success: false, error: result.error }
  }

  if (ctx.cachedEntry && (ctx.cachedEntry as EntryRow).id === entryId) {
    ctx.cachedEntry = null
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

type BulkUpdates = { status?: string; data?: Record<string, unknown> }

type BulkFailure = { entryId: string; error: { code: string; message: string } }

type BulkOutcome = {
  results: Record<string, unknown>[]
  auditEntries: AuditEntry[]
  errors: BulkFailure[]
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
      .set({ ...setClause, version: row.version + 1, updatedAt: now })
      .where(eq(entries.id, row.id))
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
  settled: EntryRow[][]
): void {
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
  })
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
    try {
      const settled = (await (ctx.db as any).batch(statements)) as unknown as EntryRow[][]
      recordBulkBatchSettled(ctx, outcome, chunk, settled)
    } catch {
      await updateBulkRows(
        ctx,
        outcome,
        chunk.map((row) => row.id),
        updates
      )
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
  const { entryIds, updates } = payload as { entryIds: string[]; updates: BulkUpdates }

  const invalidIds = bulkIdsError(entryIds)
  if (invalidIds) {
    return { success: false, error: invalidIds }
  }

  const outcome: BulkOutcome = { results: [], auditEntries: [], errors: [] }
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
