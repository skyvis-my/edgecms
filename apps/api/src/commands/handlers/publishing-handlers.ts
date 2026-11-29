import { ragService } from '@/ai/rag.service'
import { scheduleDeferredWork } from '../deferred-work'
import type { CommandHandler } from '../engine'
import { checkTransition, loadEntrySnapshot, updateEntry } from './entry-transition'

export const handlePublishNow: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const rejected = checkTransition(loaded.currentStatus, 'published')
  if (rejected) {
    return rejected
  }

  const updated = await updateEntry(ctx, entryId, { status: 'published' })
  if (!updated.success) {
    return updated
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

export const handleUnpublishNow: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const rejected = checkTransition(loaded.currentStatus, 'draft')
  if (rejected) {
    return rejected
  }

  const updated = await updateEntry(ctx, entryId, { status: 'draft' })
  if (!updated.success) {
    return updated
  }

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
