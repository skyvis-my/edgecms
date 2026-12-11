import { ragService } from '@/ai/rag.service'
import { scheduleDeferredWork } from '../deferred-work'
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
  if ((updated.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
    await cancelDurableSchedule(ctx, entryId)
  }

  scheduleDeferredWork(
    ctx,
    ragService.indexPublishedEntry(ctx.db, ctx.env, entryId, ctx.tenantScope),
    'rag_indexing'
  )

  return {
    success: true,
    data: updated.data,
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'publish',
        changes: { status: 'published' },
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
  if ((updated.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
    await cancelDurableSchedule(ctx, entryId)
  }

  // Ticket 5c: unpublishing must tear the vector down with the status flip —
  // retain-on-read masks serving, but the stale vector keeps consuming topK
  // and its metadata snippet can resurface if D1 text later empties.
  scheduleDeferredWork(
    ctx,
    ragService.removePublishedEntry(ctx.env, entryId, ctx.tenantScope),
    'rag_vector_teardown'
  )

  return {
    success: true,
    data: updated.data,
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'unpublish',
        changes: { status: 'draft' },
      },
    ],
  }
}
