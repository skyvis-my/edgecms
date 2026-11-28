import { collectionsRepository } from '@/collections/collections.repository'
import { entriesService } from '@/entries/entries.service'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { cancelSchedule as cancelScheduleDO, notifySchedule } from '@/scheduling/scheduler.service'
import { scheduleIntentsRepository } from '@/scheduling/schedule-intents.repository'
import { getDeferredWorkScheduler } from '../deferred-work'
import type { CommandHandler } from '../engine'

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

  const entryResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!entryResult.success) {
    return { success: false, error: entryResult.error }
  }

  const currentStatus = entryResult.data.status
  const collection = await collectionsRepository.findById(
    ctx.db,
    entryResult.data.collectionId,
    ctx.tenantScope
  )

  const transition = validateTransition(currentStatus, 'scheduled')
  if (!transition.valid) {
    return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
  }

  const before = entryResult.data as unknown as Record<string, unknown>

  const result = await entriesService.update(
    ctx.db,
    entryId,
    { status: 'scheduled', publishAt },
    ctx.actor.userId,
    undefined,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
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
    data: result.data as unknown as Record<string, unknown>,
    before,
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

  const entryResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!entryResult.success) {
    return { success: false, error: entryResult.error }
  }

  const currentStatus = entryResult.data.status
  const collection = await collectionsRepository.findById(
    ctx.db,
    entryResult.data.collectionId,
    ctx.tenantScope
  )

  if (currentStatus !== 'published') {
    return {
      success: false,
      error: {
        code: 'INVALID_TRANSITION',
        message: `Can only schedule unpublish for published entries, current status: '${currentStatus}'`,
      },
    }
  }

  const before = entryResult.data as unknown as Record<string, unknown>

  const result = await entriesService.update(
    ctx.db,
    entryId,
    { unpublishAt },
    ctx.actor.userId,
    undefined,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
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
    data: result.data as unknown as Record<string, unknown>,
    before,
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

  const entryResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!entryResult.success) {
    return { success: false, error: entryResult.error }
  }

  const currentStatus = entryResult.data.status

  const before = entryResult.data as unknown as Record<string, unknown>

  const updates: Record<string, unknown> = { publishAt: null, unpublishAt: null }

  if (currentStatus === 'scheduled') {
    const transition = validateTransition(currentStatus, 'draft')
    if (!transition.valid) {
      return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
    }
    updates.status = 'draft'
  }

  const result = await entriesService.update(
    ctx.db,
    entryId,
    updates,
    ctx.actor.userId,
    undefined,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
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
      ...(result.data as unknown as Record<string, unknown>),
      ...(schedulerSyncRequired ? { schedulerSyncRequired: true as const } : {}),
    },
    before,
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
