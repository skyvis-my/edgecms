import { ragService } from '@/ai/rag.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { collectAssetIdsFromEntryData } from '@/entries/publishing-effects'
import { scheduleDeferredWork } from '../deferred-work'
import { ftsService } from '@/search/fts.service'
import type { CommandHandler } from '../engine'
import { checkTransition, loadEntrySnapshot, updateEntry } from './entry-transition'
import { cancelDurableSchedule } from './scheduling-handlers'

export const handlePublishNow: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId } = payload as { entryId: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const rejected = checkTransition(loaded.currentStatus, 'published')
  if (rejected) {
    return rejected
  }

  const updated = await updateEntry(ctx, entryId, { status: 'published' }, optimisticVersion)
  if (!updated.success) {
    return updated
  }

  // Ticket 8: publishNow supersedes any armed schedule — disarm intents +
  // DO arm like handleUpdateEntry does.
  // R18 P2-14 (MAIN parity): an unconfirmed cancel surfaces as
  // schedulerSyncRequired, never silent.
  // R27 P3 (MAIN parity): capture the supersede BEFORE the update from the
  // loaded snapshot — reading only the service's post-update flag skips the
  // cancel entirely when that capture misses (e.g. batch-path results).
  const supersedesSchedule =
    loaded.currentStatus === 'scheduled' ||
    typeof (loaded.before as { publishAt?: unknown }).publishAt === 'string' ||
    typeof (loaded.before as { unpublishAt?: unknown }).unpublishAt === 'string' ||
    (updated.data as { scheduleSuperseded?: boolean }).scheduleSuperseded === true
  const schedulerSyncRequired = supersedesSchedule
    ? await cancelDurableSchedule(ctx, entryId)
    : false

  scheduleDeferredWork(
    ctx,
    ragService.indexPublishedEntry(ctx.db, ctx.env, entryId, ctx.tenantScope),
    'rag_indexing'
  )
  // R6 P2 (MAIN parity, fork-adapted published-only FTS): sync beside RAG.
  scheduleDeferredWork(
    ctx,
    ftsService.syncPublishedEntry(ctx.db, {
      ...(updated.data as { id: string; collectionId: string; data?: unknown; slug?: string | null }),
      tenantId: ctx.tenantScope ?? undefined,
    }),
    'fts_indexing'
  )

  return {
    success: true,
    data: {
      ...(updated.data as unknown as Record<string, unknown>),
      ...(schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'publish',
        // R5 P2 #41: full row (entry-handlers convention) for sync pull upserts.
        changes: updated.data as unknown as Record<string, unknown>,
      },
    ],
  }
}

export const handleUnpublishNow: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId } = payload as { entryId: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const rejected = checkTransition(loaded.currentStatus, 'draft')
  if (rejected) {
    return rejected
  }

  const updated = await updateEntry(ctx, entryId, { status: 'draft' }, optimisticVersion)
  if (!updated.success) {
    return updated
  }

  // Ticket 8: unpublishNow likewise supersedes any armed schedule.
  // R18 P2-14 (MAIN parity): an unconfirmed cancel surfaces as
  // schedulerSyncRequired, never silent.
  // R27 P3 (MAIN parity): capture the supersede BEFORE the update from the
  // loaded snapshot — reading only the service's post-update flag skips the
  // cancel entirely when that capture misses (e.g. batch-path results).
  const supersedesSchedule =
    loaded.currentStatus === 'scheduled' ||
    typeof (loaded.before as { publishAt?: unknown }).publishAt === 'string' ||
    typeof (loaded.before as { unpublishAt?: unknown }).unpublishAt === 'string' ||
    (updated.data as { scheduleSuperseded?: boolean }).scheduleSuperseded === true
  const schedulerSyncRequired = supersedesSchedule
    ? await cancelDurableSchedule(ctx, entryId)
    : false

  // Ticket 5c: unpublishing must tear the vector down with the status flip —
  // retain-on-read masks serving, but the stale vector keeps consuming topK
  // and its metadata snippet can resurface if D1 text later empties.
  scheduleDeferredWork(
    ctx,
    ragService.removePublishedEntry(ctx.env, entryId, ctx.tenantScope),
    'rag_vector_teardown'
  )
  // R6 P2 (MAIN parity, fork-adapted): the fork index is published-only,
  // so retract removes the row.
  scheduleDeferredWork(
    ctx,
    ftsService.removeEntry(ctx.db, entryId, ctx.tenantScope ?? undefined),
    'fts_index_teardown'
  )

  // R6 P1 (MAIN parity): purge immutable asset edge copies on retract.
  if (loaded.currentStatus === 'published') {
    const assetTags = collectAssetIdsFromEntryData(
      (loaded.before as { data?: unknown } | undefined)?.data
    ).map((assetId) => `t:${ctx.tenantScope?.trim() || 'global'}:a:${assetId}`)
    // R21 P2-07: purge EVERY referenced asset in 100-tag chunks — slicing
    // to the first 100 left the tail serving immutable edge copies.
    for (let i = 0; i < assetTags.length; i += 100) {
      scheduleDeferredWork(
        ctx,
        cdnPurgeService.purgeCloudflareCacheTags(ctx.env, assetTags.slice(i, i + 100)),
        'asset_cache_purge_retract'
      )
    }
  }

  return {
    success: true,
    data: {
      ...(updated.data as unknown as Record<string, unknown>),
      ...(schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'unpublish',
        // R5 P2 #41: full row (see publish above).
        changes: updated.data as unknown as Record<string, unknown>,
      },
    ],
  }
}
