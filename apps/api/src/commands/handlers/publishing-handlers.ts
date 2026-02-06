import { entriesService } from '@/entries/entries.service'
import type { CommandHandler } from '../engine'

/**
 * Handle publishNow command.
 *
 * Updates an entry's status to 'published', recording the state transition
 * in the audit log.
 */
export const handlePublishNow: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const result = await entriesService.update(
    ctx.db,
    entryId,
    { status: 'published' },
    ctx.actor.userId
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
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

/**
 * Handle unpublishNow command.
 *
 * Updates an entry's status to 'draft', recording the state transition
 * in the audit log.
 */
export const handleUnpublishNow: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const result = await entriesService.update(ctx.db, entryId, { status: 'draft' }, ctx.actor.userId)

  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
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
