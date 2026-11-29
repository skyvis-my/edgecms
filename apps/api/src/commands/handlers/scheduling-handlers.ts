import { collectionsRepository } from '@/collections/collections.repository'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { cancelSchedule as cancelScheduleDO, notifySchedule } from '@/scheduling/scheduler.service'
import { scheduleIntentsRepository } from '@/scheduling/schedule-intents.repository'
import { getDeferredWorkScheduler } from '../deferred-work'
import type { CommandHandler } from '../engine'
import { checkTransition, loadEntrySnapshot, updateEntry } from './entry-transition'

function scheduleOrAwaitSchedulerNotify(
  ctx: Parameters<CommandHandler>[0],
  attempt: Promise<void>,
  meta: { retryable?: boolean; entryId: string }
): Promise<void> {
  const guarded = attempt.catch((err: unknown) => {
    logger.error('scheduler_notification_failed', {
      ...meta,
      error: err instanceof Error ? err.message : String(err),
    })
  })
  const scheduler = getDeferredWorkScheduler(ctx)
  if (scheduler) {
    try {
      scheduler(guarded)
      return Promise.resolve()
    } catch (err) {
      logger.error('scheduler_notification_failed', {
        ...meta,
        error: err instanceof Error ? err.message : String(err),
      })
      return Promise.resolve()
    }
  }
  return guarded
}

export const handleSchedulePublish: CommandHandler = async (ctx, payload) => {
  const { entryId, publishAt } = payload as { entryId: string; publishAt: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const collection = await collectionsRepository.findById(
    ctx.db,
    loaded.entry.collectionId,
    ctx.tenantScope
  )

  const rejected = checkTransition(loaded.currentStatus, 'scheduled')
  if (rejected) {
    return rejected
  }

  const updated = await updateEntry(ctx, entryId, { status: 'scheduled', publishAt })
  if (!updated.success) {
    return updated
  }

  await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'publish',
    scheduledAt: publishAt,
    tenantScope: ctx.tenantScope,
    status: 'pending',
  })
  if (ctx.env) {
    await scheduleOrAwaitSchedulerNotify(
      ctx,
      (async () => {
        await notifySchedule(ctx.env as unknown as Env, entryId, 'publish', publishAt, {
          collectionSlug: collection?.slug,
          locales: collection?.supportedLocales,
          tenantScope: ctx.tenantScope,
        })
        await scheduleIntentsRepository.markDone(ctx.db, entryId, 'publish')
      })(),
      { retryable: true, entryId }
    )
  }

  return {
    success: true,
    data: updated.data,
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'schedulePublish',
        changes: { status: 'scheduled', publishAt },
      },
    ],
  }
}

export const handleScheduleUnpublish: CommandHandler = async (ctx, payload) => {
  const { entryId, unpublishAt } = payload as { entryId: string; unpublishAt: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const collection = await collectionsRepository.findById(
    ctx.db,
    loaded.entry.collectionId,
    ctx.tenantScope
  )

  if (loaded.currentStatus !== 'published') {
    return {
      success: false,
      error: {
        code: 'INVALID_TRANSITION',
        message: `Can only schedule unpublish for published entries, current status: '${loaded.currentStatus}'`,
      },
    }
  }

  const updated = await updateEntry(ctx, entryId, { unpublishAt })
  if (!updated.success) {
    return updated
  }

  await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'unpublish',
    scheduledAt: unpublishAt,
    tenantScope: ctx.tenantScope,
    status: 'pending',
  })
  if (ctx.env) {
    await scheduleOrAwaitSchedulerNotify(
      ctx,
      (async () => {
        await notifySchedule(ctx.env as unknown as Env, entryId, 'unpublish', unpublishAt, {
          collectionSlug: collection?.slug,
          locales: collection?.supportedLocales,
          tenantScope: ctx.tenantScope,
        })
        await scheduleIntentsRepository.markDone(ctx.db, entryId, 'unpublish')
      })(),
      { entryId }
    )
  }

  return {
    success: true,
    data: updated.data,
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'scheduleUnpublish',
        changes: { unpublishAt },
      },
    ],
  }
}

export const handleCancelSchedule: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const loaded = await loadEntrySnapshot(ctx, entryId)
  if (!loaded.success) {
    return loaded
  }

  const updates: Record<string, unknown> = { publishAt: null, unpublishAt: null }

  if (loaded.currentStatus === 'scheduled') {
    const rejected = checkTransition(loaded.currentStatus, 'draft')
    if (rejected) {
      return rejected
    }
    updates.status = 'draft'
  }

  const updated = await updateEntry(ctx, entryId, updates)
  if (!updated.success) {
    return updated
  }

  await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'publish',
    scheduledAt: null,
    tenantScope: ctx.tenantScope,
    status: 'cancelled',
  })
  await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'unpublish',
    scheduledAt: null,
    tenantScope: ctx.tenantScope,
    status: 'cancelled',
  })
  let schedulerSyncRequired = false
  try {
    if (ctx.env) {
      await cancelScheduleDO(ctx.env as unknown as Env, entryId, 'publish')
      await cancelScheduleDO(ctx.env as unknown as Env, entryId, 'unpublish')
      await scheduleIntentsRepository.markDone(ctx.db, entryId, 'publish')
      await scheduleIntentsRepository.markDone(ctx.db, entryId, 'unpublish')
    }
  } catch (err) {
    schedulerSyncRequired = true
    logger.error('scheduler_cancel_failed_sync_required', {
      error: err instanceof Error ? err.message : String(err),
      entryId,
      retryable: true,
    })
  }

  return {
    success: true,
    data: {
      ...updated.data,
      ...(schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    before: loaded.before,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'cancelSchedule',
        changes: updates,
      },
    ],
  }
}
