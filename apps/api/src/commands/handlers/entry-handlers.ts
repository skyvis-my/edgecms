import { and, eq, sql } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import { ragService } from '@/ai/rag.service'
import { collections, entries, entryVersions } from '@/database/schema'
import type { Database } from '@/database/db'
import {
  entriesService,
  validateEntryFieldData,
  validateLocalizedFields,
} from '@/entries/entries.service'
import { ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import type { EntryRow } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { scheduleDeferredWork } from '../deferred-work'
import type { CommandContext, CommandHandler } from '../engine'
import { cancelDurableSchedule } from './scheduling-handlers'
import { entryStatuses, isCommandLifecycleStatus, isEntryStatus } from '@/shared/schemas/entry'
import { retentionService } from '@/versioning/retention.service'
import { snapshotTenantId } from '@/versioning/versioning.service'

/**
 * r10u-F2: ceiling on the embedding fan-out one bulk command may schedule.
 *
 * Every reindex is a Cloudflare AI subrequest plus a Vectorize upsert, so the
 * cost is real; the repo's batch convention (`ENTRY_BATCH_MAX_IDS`,
 * entries/entries.repository.ts:17 — the same constant `handleBulkUpdate`'s own
 * >100-id rejection mirrors) is used as the fence instead of inventing a second
 * number. `handleBulkUpdate` already refuses more than 100 ids, so this cannot
 * drop work the documented input cap allows; it exists so a future widening of
 * that input cap cannot turn one command into an unbounded embedding storm.
 */
export const RAG_BULK_REINDEX_MAX = ENTRY_BATCH_MAX_IDS

/**
 * The status the row actually carries AFTER a committed write.
 *
 * Prefer the row the driver returned; fall back to the requested status (the
 * write set it) and then to the pre-read row, because a data-only update cannot
 * change status and some D1 doubles return a `returning()` payload that omits
 * columns. Guessing "not published" would silently keep serving the pre-edit
 * vector, which is the defect being fixed.
 */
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
 * r10u-F2: a data edit on a row that is (still) published must refresh
 * `content:<tenant>:<entry>`.
 *
 * The lifecycle guard below only rejects *transitions* touching
 * published/scheduled, so a payload that omits `status` — or repeats it — writes
 * straight through. Without this call the vector keeps the pre-edit title and
 * 300-char snippet, and because the row is still `published`,
 * `retainStillPublished` (rag.service.ts) cannot filter it out: `searchRag` keeps
 * surfacing text the author already removed. The REST path already reindexes
 * (publishing-effects.ts:276-281); this makes the command plane agree.
 *
 * Deliberately NOT `runPublishingEffects`: that also writes sync change-logs,
 * purges cache tags and emits webhooks, which the engine owns for this path.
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
 * Batched form of `scheduleRagReindexIfPublished`: one deferred job for the whole
 * command, de-duplicated (a repeated id in `entryIds` would otherwise embed the
 * same row twice) and capped at `RAG_BULK_REINDEX_MAX`.
 *
 * Legs run sequentially, not concurrently — N parallel AI subrequests out of a
 * single `waitUntil` is the shape the Workers budget cannot absorb — and each leg
 * swallows its own rejection so one dead entry cannot abandon the rows behind it.
 */
function scheduleBulkRagReindex(ctx: CommandContext, publishedEntryIds: Iterable<string>): void {
  const scheduled = (ctx.ragReindexScheduledIds ??= new Set())
  const unique = [...new Set(publishedEntryIds)].filter((id) => !scheduled.has(id))
  for (const id of unique) scheduled.add(id)
  if (unique.length === 0) return
  const targets = unique.slice(0, RAG_BULK_REINDEX_MAX)
  if (targets.length < unique.length) {
    logger.warn('bulk_rag_reindex_capped', {
      requested: unique.length,
      scheduled: targets.length,
      skipped: unique.length - targets.length,
      limit: RAG_BULK_REINDEX_MAX,
    })
  }
  scheduleDeferredWork(
    ctx,
    targets.reduce(
      (chain, entryId) =>
        chain.then(() =>
          ragService
            .indexPublishedEntry(ctx.db, ctx.env, entryId, ctx.tenantScope)
            .catch(() => false)
        ),
      Promise.resolve() as Promise<unknown>
    ),
    'rag_reindex_after_bulk_update'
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

/**
 * Handle createEntry command.
 *
 * Delegates to the entries service to create a new entry,
 * producing an audit entry for the creation.
 */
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

  // QRY-05: cache the created row on the context for downstream reuse.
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

/**
 * Handle updateEntry command.
 *
 * Supports optimistic concurrency via version checking.
 * Emits the full updated row in audit changes for sync pull upsert semantics.
 */
export const handleUpdateEntry: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId, slug, status, data } = payload as {
    entryId: string
    slug?: string
    status?: string
    data?: Record<string, unknown>
  }

  // Capture before-state for webhook events, reusing the context-cached
  // row when this context already loaded the same entry (QRY-05).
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

  // A status-changing update superseded an armed schedule (service cleared
  // the timestamps). The DO arm must be cancelled here too — the REST
  // controller does, and leaving the command path without it orphaned the
  // flag (stale intent + armed DO until authority check aborts it).
  let schedulerSyncRequired = false
  if ((result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
    schedulerSyncRequired = await cancelDurableSchedule(ctx, entryId)
  }

  // QRY-05: refresh the context cache with the updated row.
  ctx.cachedEntry = result.data as EntryRow
  scheduleDeferredWork(
    ctx,
    retentionService.enforceRetention(ctx.db, entryId, {}, ctx.tenantScope ?? 'global'),
    'version_retention'
  )
  scheduleRagReindexIfPublished(
    ctx,
    entryId,
    result.data as unknown as Record<string, unknown> | null,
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
        // Sync pull consumers require a full entry row for upsert semantics.
        changes: result.data as unknown as Record<string, unknown>,
      },
    ],
  }
}

/**
 * Handle deleteEntry command.
 *
 * Delegates to the entries service to soft/hard delete, then tears down any
 * scheduler arm the row carried.
 */
export const handleDeleteEntry: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const result = await entriesService.deleteById(ctx.db, entryId, ctx.tenantScope)

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // r10u-F1: the vector outlives the row unless this call tears it down.
  // `deleteById` only runs its publishing effects — including the RAG teardown at
  // publishing-effects.ts:283-285 — when the caller passes `effects`, which the
  // command plane deliberately does not (the engine owns change-logs, cache
  // invalidation and webhooks here). Entries are HARD-deleted
  // (entries.repository.ts), so the orphan `content:<tenant>:<entry>` carried the
  // deleted document's title + 300-char snippet in a shared production index with
  // no reclaim path. Same call shape as `handleUnpublishNow`, and unconditional for
  // the same reason: `deleteByIds` is idempotent for missing ids, so gating on the
  // pre-delete status would only risk keeping the orphan.
  //
  // `ctx.tenantScope` must be passed explicitly: the row is gone, so the
  // best-effort resolution inside `removeEntryVectors` can no longer find it.
  scheduleDeferredWork(
    ctx,
    ragService.removeEntryVectors(ctx.db, ctx.env, entryId, ctx.tenantScope),
    'rag_vector_teardown'
  )

  // Deleting the row does not cancel the Durable Object alarm. Without this the
  // DO keeps firing the transition against a dead entry and retries until
  // TRANSITION_MAX_RETRIES, spending a command execution, a processed_commands
  // ledger row and an error log per attempt. Gated on `hadArmedSchedule` so an
  // ordinary draft delete costs no DO round-trips and writes no intent rows.
  //
  // Cancel failure does NOT abort the delete (it is already committed) and is not
  // swallowed: cancelDurableSchedule logs it, leaves the intents open for the
  // sweeper to replay, and returns true so the response says
  // `schedulerSyncRequired` — "could not confirm" must never read as "nothing armed".
  const schedulerSyncRequired = result.data.hadArmedSchedule
    ? await cancelDurableSchedule(ctx, entryId)
    : false

  if (ctx.cachedEntry && (ctx.cachedEntry as EntryRow).id === entryId) {
    ctx.cachedEntry = null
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

/**
 * Remove a snapshot row this call created but whose UPDATE leg did not apply, so
 * a rejected write never leaves history describing a payload the entry carries.
 * Best-effort: the conflict is the response, not the cleanup failure.
 */
async function deleteSnapshotByIdQuietly(db: Database, id: string): Promise<void> {
  try {
    await db.delete(entryVersions).where(eq(entryVersions.id, id))
  } catch {
    logger.warn('bulk_update_snapshot_orphan_cleanup_failed', { snapshotId: id })
  }
}

/**
 * Handle bulkUpdate command.
 *
 * Iterates over entry IDs and applies the same updates to each.
 * Produces one audit entry per updated entry.
 */
export const handleBulkUpdate: CommandHandler = async (ctx, payload) => {
  const { entryIds, updates: rawUpdates } = payload as {
    entryIds: string[]
    updates: { status?: string; data?: Record<string, unknown> }
  }
  // Whitelist once (W5-08 P3): the payload is an unbounded Record at the
  // command boundary, and the sequential leg below spreads `updates` into
  // entriesService.update — extra publishAt/unpublishAt would be stored
  // with no intent/DO arm. Only status/data may ride a bulk update; the
  // batched leg already writes exactly these two fields.
  const updates: { status?: string; data?: Record<string, unknown> } = {
    ...(rawUpdates?.status !== undefined ? { status: rawUpdates.status } : {}),
    ...(rawUpdates?.data !== undefined ? { data: rawUpdates.data } : {}),
  }

  if (!Array.isArray(entryIds) || entryIds.length === 0) {
    return {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'entryIds must be a non-empty array' },
    }
  }
  if (entryIds.length > 100) {
    return {
      success: false,
      error: { code: 'BAD_REQUEST', message: 'entryIds exceeds maximum of 100' },
    }
  }

  const results: Record<string, unknown>[] = []
  const auditEntries: Array<{
    entityType: string
    entityId: string
    action: string
    changes?: Record<string, unknown>
  }> = []
  const errors: Array<{ entryId: string; error: { code: string; message: string } }> = []
  // r10u-F2: rows that are still published after this command. Their vectors carry
  // the pre-edit title/snippet until reindexed, and `retainStillPublished` cannot
  // filter them (the row IS published), so the stale text keeps ranking.
  const publishedEntryIds: string[] = []

  // QRY-02: pre-fetch all entries in a single findByIds query when the
  // service supports it, so lifecycle validation happens in memory instead
  // of issuing N sequential findById roundtrips.
  let prefetched: Map<string, EntryRow> | null = null
  if (typeof (entriesService as unknown as { findByIds?: unknown }).findByIds === 'function') {
    try {
      const batchResult = await entriesService.findByIds(ctx.db, entryIds, ctx.tenantScope)
      if (batchResult.success) {
        prefetched = new Map(batchResult.data.map((e) => [e.id, e as EntryRow]))
      }
    } catch {
      prefetched = null
    }
  }

  async function loadBefore(entryId: string) {
    const hit = prefetched?.get(entryId)
    if (hit) return { success: true as const, data: hit }
    return entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  }

  // C2-BULK-PARITY: the batched leg below writes `updates.status` / `updates.data`
  // into the row verbatim, while the sequential fallback hands the same payload to
  // entriesService.update. Whichever leg runs must therefore answer the same way,
  // so the whole payload is validated once here — before a single statement is
  // built — against the same contract `update` applies (status enum, lifecycle
  // state machine, localized shape, declared field types). Read paths filter
  // `status = 'published'` (public/query-filter.ts:312), so an out-of-enum status
  // would silently hide up to 100 entries behind a success response.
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
    for (const entryId of entryIds) {
      const beforeResult = await loadBefore(entryId)
      if (!beforeResult.success) {
        return { success: false, error: beforeResult.error }
      }

      const beforeStatus = String(beforeResult.data.status)
      if (isBlockedLifecycleStatusChange(updates.status, beforeStatus)) {
        return {
          success: false,
          error: lifecycleCommandError(updates.status, beforeStatus),
        }
      }

      // A same-status write is a data edit, not a transition (entries.service
      // `update` applies the state machine only when the status changes).
      if (updates.status !== beforeStatus) {
        const transition = validateTransition(beforeStatus, updates.status)
        if (!transition.valid) {
          return {
            success: false,
            error: { code: 'INVALID_STATUS_TRANSITION', message: transition.error },
          }
        }
      }
    }
  }

  // Only the prefetched shape needs this: without a prefetch every leg already
  // goes through `update`, which validates per entry (partial-success contract).
  const incomingData = updates.data
  if (incomingData !== undefined && prefetched) {
    const collectionIds: string[] = []
    for (const entryId of entryIds) {
      const row = prefetched.get(entryId)
      if (row && !collectionIds.includes(row.collectionId)) {
        collectionIds.push(row.collectionId)
      }
    }
    const found =
      collectionIds.length > 0
        ? await collectionsRepository.findByIds(ctx.db, collectionIds, ctx.tenantScope)
        : []
    const collectionsById = new Map(found.map((collection) => [collection.id, collection]))
    for (const collectionId of collectionIds) {
      const collection = collectionsById.get(collectionId)
      if (!collection) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: `Collection '${collectionId}' not found` },
        }
      }
      const localeValidation = validateLocalizedFields(
        incomingData,
        collection.fields,
        collection.supportedLocales
      )
      if (!localeValidation.valid) {
        return { success: false, error: { code: 'VALIDATION_ERROR', message: localeValidation.error } }
      }
      const fieldValidation = validateEntryFieldData(incomingData, collection.fields, false)
      if (!fieldValidation.valid) {
        return { success: false, error: { code: 'VALIDATION_ERROR', message: fieldValidation.error } }
      }
    }
  }

  // ATM-06: when every target is prefetched and the driver supports
  // db.batch(), apply all updates + version snapshots in batched D1
  // roundtrips (chunked) instead of 2N sequential statements.
  const canBatch =
    prefetched !== null &&
    typeof (ctx.db as unknown as { batch?: unknown }).batch === 'function' &&
    (updates as { slug?: string }).slug === undefined
  if (canBatch && prefetched) {
    const targets: EntryRow[] = []
    const queued = new Set<string>()
    for (const entryId of entryIds) {
      const row = (prefetched as Map<string, EntryRow>).get(entryId)
      if (!row) {
        errors.push({ entryId, error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` } })
      } else if (!queued.has(row.id)) {
        // A repeated id would queue two CAS legs against the same version: the
        // first wins and the second reports a conflict the caller never caused.
        queued.add(row.id)
        targets.push(row)
      }
    }
    const now = new Date().toISOString()
    const CHUNK_ENTRIES = 25
    for (let i = 0; i < targets.length; i += CHUNK_ENTRIES) {
      const chunk = targets.slice(i, i + CHUNK_ENTRIES)
      const snapshotIds = new Map<string, string>()
      const statements = chunk.flatMap((row) => {
        const snapshotId = crypto.randomUUID()
        snapshotIds.set(row.id, snapshotId)
        return [
          // R3-BULK-CAS: the UPDATE is compare-and-swap on the version this call
          // read. Without the predicate a single-entry save that lands between the
          // findByIds prefetch and this statement is silently replaced (lost
          // update) and both writers label the SAME snapshot version. SQLite
          // assigns the next version so the label can never be stale, and the
          // miss is reported per entry as VERSION_CONFLICT instead of absorbed by
          // the fallback below. Mirrors the single-entry CAS in entries.service
          // `update` (DB-side `version + 1` + WHERE pin on the read version).
          ctx.db
            .update(entries)
            .set({
              ...(updates.status !== undefined ? { status: updates.status } : {}),
              ...(updates.data !== undefined ? { data: updates.data } : {}),
              version: sql`${entries.version} + 1`,
              updatedAt: now,
            })
            .where(
              and(
                eq(entries.id, row.id),
                eq(entries.version, row.version),
                // P3-7: same single-statement tenant predicate as the
                // repository update (version CAS above already prevents
                // double lifecycle transitions on this leg).
                sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${ctx.tenantScope ?? 'global'})`
              )
            )
            .returning(),
          ctx.db
            .insert(entryVersions)
            .values({
              id: snapshotId,
              entryId: row.id,
              // R3-BULK-TENANT: the denormalized scope is part of the snapshot
              // contract — every other entryVersions writer sets it
              // (entries.service.ts `update` batch + restore paths,
              // versioning.service.ts:362,:444) and listVersions projects it
              // (versioning.service.ts:133), so omitting it here published
              // `tenantId: null` to API consumers and left the row unfindable for
              // any tenant_id predicate.
              tenantId: snapshotTenantId(ctx.tenantScope, row),
              // Label with the version the DATABASE wrote (same batch, later
              // statement), not this request's number, so the row can never
              // collide with the snapshot the winning writer already stored.
              version: sql`(SELECT ${entries.version} FROM ${entries} WHERE ${entries.id} = ${row.id})` as unknown as number,
              data: (updates.data ?? row.data) as Record<string, unknown>,
              createdBy: ctx.actor.userId ?? null,
              createdAt: now,
            })
            .onConflictDoNothing({ target: [entryVersions.entryId, entryVersions.version] })
            .returning(),
        ]
      })
      let settled: EntryRow[][] | null = null
      try {
        settled = (await (ctx.db as any).batch(statements)) as unknown as EntryRow[][]
      } catch (batchErr) {
        // Batch chunk failed: fall back to per-entry service updates for this
        // chunk to preserve partial-success semantics. This used to be the
        // NORMAL path for every bulk/AI update — the snapshot insert below
        // labeled rows with the pre-update version, which collides with the
        // snapshot the single-entry writers already leave at the entry's
        // current version (entry_versions_entry_version_unique). A silent
        // fallback hides that (and any other batch failure) as 2N sequential
        // writes, so the reason is now logged.
        logger.warn('bulk_update_batch_fallback', {
          chunkSize: chunk.length,
          error: batchErr instanceof Error ? batchErr.message : String(batchErr),
        })
      }
      if (settled) {
        for (const [idx, row] of chunk.entries()) {
          const updated = (settled[idx * 2] as EntryRow[] | undefined)?.[0]
          if (updated) {
            results.push(updated as unknown as Record<string, unknown>)
            auditEntries.push({
              entityType: 'entry',
              entityId: row.id,
              action: 'update',
              changes: updated as unknown as Record<string, unknown>,
            })
            if (idx === 0) ctx.cachedEntry = updated
            scheduleDeferredWork(
              ctx,
              retentionService.enforceRetention(ctx.db, row.id, {}, ctx.tenantScope ?? 'global'),
              'version_retention'
            )
            if (
              committedEntryStatus(
                updated as unknown as Record<string, unknown>,
                row as unknown as Record<string, unknown>,
                updates.status
              ) === 'published'
            ) {
              publishedEntryIds.push(row.id)
            }
            continue
          }
          // CAS miss: the row moved (or vanished) after the prefetch. Never keep
          // a snapshot this call may have inserted for a write that did not land.
          const orphan = snapshotIds.get(row.id)
          if (orphan) await deleteSnapshotByIdQuietly(ctx.db, orphan)
          const current = await entriesService.findById(ctx.db, row.id, ctx.tenantScope)
          if (current.success) {
            errors.push({
              entryId: row.id,
              error: {
                code: 'VERSION_CONFLICT',
                message: `Expected version ${row.version} but found ${current.data.version}`,
              },
            })
          } else {
            errors.push({
              entryId: row.id,
              error: { code: 'NOT_FOUND', message: `Entry '${row.id}' not found` },
            })
          }
        }
      } else {
        for (const row of chunk) {
          const result = await entriesService.update(
            ctx.db,
            row.id,
            updates,
            ctx.actor.userId,
            undefined,
            ctx.tenantScope
          )
          if (result.success) {
            results.push(result.data as unknown as Record<string, unknown>)
            auditEntries.push({
              entityType: 'entry',
              entityId: row.id,
              action: 'update',
              changes: result.data as unknown as Record<string, unknown>,
            })
            scheduleDeferredWork(
              ctx,
              retentionService.enforceRetention(ctx.db, row.id, {}, ctx.tenantScope ?? 'global'),
              'version_retention'
            )
            if (
              committedEntryStatus(
                result.data as unknown as Record<string, unknown>,
                row as unknown as Record<string, unknown>,
                updates.status
              ) === 'published'
            ) {
              publishedEntryIds.push(row.id)
            }
          } else {
            errors.push({ entryId: row.id, error: result.error })
          }
        }
      }
    }
    // Ensure audit entries carry full rows even when the batch driver
    // returns empty returning() payloads (some D1 mocks).
    if (results.length === 0 && errors.length === 0) {
      for (const entryId of entryIds) {
        errors.push({ entryId, error: { code: 'BULK_UPDATE_FAILED', message: 'Batch update returned no rows' } })
      }
    }
  } else {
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
        results.push(result.data as unknown as Record<string, unknown>)
        auditEntries.push({
          entityType: 'entry',
          entityId: entryId,
          action: 'update',
          changes: result.data as unknown as Record<string, unknown>,
        })
        scheduleDeferredWork(
          ctx,
          retentionService.enforceRetention(ctx.db, entryId, {}, ctx.tenantScope ?? 'global'),
          'version_retention'
        )
        if (
          committedEntryStatus(
            result.data as unknown as Record<string, unknown>,
            prefetched?.get(entryId) as unknown as Record<string, unknown> | undefined,
            updates.status
          ) === 'published'
        ) {
          publishedEntryIds.push(entryId)
        }
      } else {
        errors.push({ entryId, error: result.error })
      }
    }
  }

  if (errors.length > 0 && results.length === 0) {
    return {
      success: false,
      error: {
        code: 'BULK_UPDATE_FAILED',
        message: `All ${errors.length} updates failed. First error: ${errors[0]?.error.message}`,
      },
    }
  }

  scheduleBulkRagReindex(ctx, publishedEntryIds)

  return {
    success: true,
    data: {
      updated: results,
      errors,
      totalUpdated: results.length,
      totalFailed: errors.length,
    },
    auditEntries,
  }
}

/**
 * Handle updateSingleton command.
 *
 * Singletons have exactly one entry per collection. If no entry exists yet,
 * one is created. Otherwise the existing entry is updated.
 */
export const handleUpdateSingleton: CommandHandler = async (ctx, payload) => {
  const { collectionId, data } = payload as {
    collectionId: string
    data: Record<string, unknown>
  }

  // Find existing entry for this singleton collection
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
    // Capture before-state for webhook events
    const before = existingEntry as unknown as Record<string, unknown>

    // Update existing singleton entry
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

    // QRY-05: cache the updated singleton row for downstream reuse.
    ctx.cachedEntry = result.data as EntryRow
    scheduleDeferredWork(
      ctx,
      retentionService.enforceRetention(ctx.db, existingEntry.id, {}, ctx.tenantScope ?? 'global'),
      'version_retention'
    )
    // r10u-F2: singletons are the most-read published rows there are, and this
    // handler never sends `status`, so the vector was refreshed exactly as often as
    // the old data was overwritten: never.
    scheduleRagReindexIfPublished(
      ctx,
      existingEntry.id,
      result.data as unknown as Record<string, unknown> | null,
      before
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

  // Create new singleton entry with canonical slug to leverage unique constraint
  const result = await entriesService.create(
    ctx.db,
    { collectionId, slug: '__singleton__', data, status: 'draft' },
    ctx.actor.userId,
    ctx.tenantScope
  )
  if (!result.success) {
    // If concurrent creation raced, re-fetch the winner and update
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
          retentionService.enforceRetention(ctx.db, winner.id, {}, ctx.tenantScope ?? 'global'),
          'version_retention'
        )
        scheduleRagReindexIfPublished(
          ctx,
          winner.id,
          updateResult.data as unknown as Record<string, unknown> | null,
          winner as unknown as Record<string, unknown>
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

  // ATM-04: singleton rows use the canonical '__singleton__' slug so the
  // (collectionId, slug) unique constraint serializes concurrent creators;
  // the loser re-fetches the winner above instead of inserting a duplicate.
  // QRY-05: cache the created row for downstream reuse.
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
