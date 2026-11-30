import { entriesService } from '@/entries/entries.service'
import { ragService } from '@/ai/rag.service'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { scheduleDeferredWork } from '../deferred-work'
import { cancelDurableSchedule } from './scheduling-handlers'
import type { CommandHandler } from '../engine'

/**
 * Does this row carry (or imply) a live scheduler transition?
 *
 * A `scheduled` entry got there via schedulePublish, and any non-null
 * publishAt/unpublishAt is the timestamp the DO was told to fire. Either way an
 * immediate publish/unpublish supersedes it, so the arm has to be taken down —
 * otherwise the alarm fires later against a status the author has since changed
 * (`draft -> published` is valid, so un-scheduled content silently goes live
 * attributed to system/scheduler), and the leftover timestamp also skews the
 * TTL scan in scheduling/ttl.service.ts.
 */
function supersedesScheduledTransition(
  currentStatus: string,
  before: Record<string, unknown>
): boolean {
  return (
    currentStatus === 'scheduled' ||
    typeof before.publishAt === 'string' ||
    typeof before.unpublishAt === 'string'
  )
}

/**
 * Handle publishNow command.
 *
 * Updates an entry's status to 'published', recording the state transition
 * in the audit log.
 */
export const handlePublishNow: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId } = payload as { entryId: string }

  // Fetch current entry to validate lifecycle transition
  const entryResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!entryResult.success) {
    return { success: false, error: entryResult.error }
  }

  const currentStatus = entryResult.data.status

  // Validate lifecycle transition to 'published'
  const transition = validateTransition(currentStatus, 'published')
  if (!transition.valid) {
    return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
  }

  // Capture before-state for webhook events
  const before = entryResult.data as unknown as Record<string, unknown>

  const supersedesSchedule = supersedesScheduledTransition(currentStatus, before)
  const changes: Record<string, unknown> = { status: 'published' }
  if (supersedesSchedule) {
    changes.publishAt = null
    changes.unpublishAt = null
  }

  const result = await entriesService.update(
    ctx.db,
    entryId,
    changes,
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // Publishing now replaces any queued transition; reuse the durable cancel so a
  // lost DO call is replayed by the sweeper instead of leaving the arm live.
  const schedulerSyncRequired = supersedesSchedule
    ? await cancelDurableSchedule(ctx, entryId)
    : false

  // Non-blocking content RAG embedding indexing: deferred via `waitUntil`
  // when available so embedding latency never delays the publish response.
  scheduleDeferredWork(
    ctx,
    ragService.indexPublishedEntry(ctx.db, ctx.env, entryId, ctx.tenantScope),
    'rag_indexing'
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
        action: 'publish',
        changes,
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
export const handleUnpublishNow: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId } = payload as { entryId: string }

  // Fetch current entry to validate lifecycle transition
  const entryResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!entryResult.success) {
    return { success: false, error: entryResult.error }
  }

  const currentStatus = entryResult.data.status

  // Validate lifecycle transition to 'draft'
  const transition = validateTransition(currentStatus, 'draft')
  if (!transition.valid) {
    return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
  }

  // Capture before-state for webhook events
  const before = entryResult.data as unknown as Record<string, unknown>

  const supersedesSchedule = supersedesScheduledTransition(currentStatus, before)
  const changes: Record<string, unknown> = { status: 'draft' }
  if (supersedesSchedule) {
    changes.publishAt = null
    changes.unpublishAt = null
  }

  const result = await entriesService.update(
    ctx.db,
    entryId,
    changes,
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // The sweeper treats a superseded intent as done WITHOUT cancelling the DO
  // (schedule-intents.repository.ts sweepScheduleIntents), so this is the only
  // place the arm can come down: an author who scheduled then un-scheduled must
  // not have the entry publish itself days later.
  const schedulerSyncRequired = supersedesSchedule
    ? await cancelDurableSchedule(ctx, entryId)
    : false

  // Symmetric with the publish leg above. Without this the command plane never
  // reclaimed `content:<tenant>:<entry>`, so unpublished content stayed
  // retrievable through RAG and the index only ever grew. Removal is
  // unconditional rather than gated on `currentStatus === 'published'` so a
  // failed earlier teardown cannot leave a permanent orphan: Vectorize
  // `deleteByIds` is idempotent for missing ids.
  scheduleDeferredWork(
    ctx,
    ragService.removeEntryVectors(ctx.db, ctx.env, entryId, ctx.tenantScope),
    'rag_vector_teardown'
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
        action: 'unpublish',
        changes,
      },
    ],
  }
}
