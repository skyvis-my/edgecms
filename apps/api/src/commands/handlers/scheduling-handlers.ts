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

/**
 * Is a schedule timestamp safe to persist and hand to the DO? (MAIN parity)
 * Payload timestamps arrive as unbounded strings; a non-parseable value
 * poisons the intent row + sweeper slots while the command reports success.
 * Reject before any write. Semantics match the DO's parseScheduledAtMs
 * (non-empty string, finite epoch millis); not imported from the DO module
 * (circular-import TDZ — see MAIN note).
 */
function isValidScheduleAt(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false
  return Number.isFinite(new Date(value).getTime())
}

export const handleSchedulePublish: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId, publishAt } = payload as { entryId: string; publishAt: string }

  if (!isValidScheduleAt(publishAt)) {
    logger.warn('schedule_publish_at_invalid', {
      entryId,
      publishAt: typeof publishAt === 'string' ? publishAt.slice(0, 40) : typeof publishAt,
    })
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: "'publishAt' must be a parseable date string (ISO 8601)",
      },
    }
  }

  // R39 P2 (timestamp normalization, MAIN parity): canonical ISO-Z form
  // flows to the intent row, the entry row, and the DO arm alike.
  const normalizedPublishAt = new Date(publishAt).toISOString()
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

  // Durable intent FIRST (MAIN parity): a crash between the writes leaves a
  // reconcilable pending intent (sweeper marks timestamp mismatch stale)
  // instead of an armed entry with no intent. Abort on intent failure before
  // touching the entry.
  const intentRecorded = await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'publish',
    scheduledAt: normalizedPublishAt,
    tenantScope: ctx.tenantScope,
    status: 'pending',
  })
  if (intentRecorded === false) {
    return {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to record the publish schedule intent; the entry was not updated. Retry the command.',
      },
    }
  }

  const updated = await updateEntry(ctx, entryId, { status: 'scheduled', publishAt: normalizedPublishAt }, optimisticVersion)
  if (!updated.success) {
    return updated
  }
  if (ctx.env) {
    await scheduleOrAwaitSchedulerNotify(
      ctx,
      (async () => {
        await notifySchedule(ctx.env as unknown as Env, entryId, 'publish', normalizedPublishAt, {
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
        changes: updated.data as unknown as Record<string, unknown>, // R7 P1: full row — partial changes are dropped by sync pull
      },
    ],
  }
}

export const handleScheduleUnpublish: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId, unpublishAt } = payload as { entryId: string; unpublishAt: string }

  if (!isValidScheduleAt(unpublishAt)) {
    logger.warn('schedule_unpublish_at_invalid', {
      entryId,
      unpublishAt: typeof unpublishAt === 'string' ? unpublishAt.slice(0, 40) : typeof unpublishAt,
    })
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: "'unpublishAt' must be a parseable date string (ISO 8601)",
      },
    }
  }

  // R39 P2 (timestamp normalization, MAIN parity): canonical ISO-Z form
  // flows to the intent row, the entry row, and the DO arm alike.
  const normalizedUnpublishAt = new Date(unpublishAt).toISOString()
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

  // Durable intent FIRST (see handleSchedulePublish).
  const intentRecorded = await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'unpublish',
    scheduledAt: normalizedUnpublishAt,
    tenantScope: ctx.tenantScope,
    status: 'pending',
  })
  if (intentRecorded === false) {
    return {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to record the unpublish schedule intent; the entry was not updated. Retry the command.',
      },
    }
  }

  // status:'published' so the service applies its same-status CAS (W5-08 P3).
  const updated = await updateEntry(ctx, entryId, { unpublishAt: normalizedUnpublishAt, status: 'published' }, optimisticVersion)
  if (!updated.success) {
    return updated
  }
  if (ctx.env) {
    await scheduleOrAwaitSchedulerNotify(
      ctx,
      (async () => {
        await notifySchedule(ctx.env as unknown as Env, entryId, 'unpublish', normalizedUnpublishAt, {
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
        changes: updated.data as unknown as Record<string, unknown>, // R7 P1: full row (see schedulePublish)
      },
    ],
  }
}

export const handleCancelSchedule: CommandHandler = async (ctx, payload, optimisticVersion) => {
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

  const updated = await updateEntry(ctx, entryId, updates, optimisticVersion)
  if (!updated.success) {
    return updated
  }

  // Ticket 49: read armed partitions BEFORE writing cancelled rows.
  const armed = await resolveArmedScopes(ctx.db, entryId, ctx.tenantScope)
  await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'publish',
    scheduledAt: null,
    tenantScope: armed.publish.tenantScope,
    status: 'cancelled',
  })
  await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'unpublish',
    scheduledAt: null,
    tenantScope: armed.unpublish.tenantScope,
    status: 'cancelled',
  })
  let schedulerSyncRequired = false
  try {
    if (ctx.env) {
      await cancelScheduleDO(ctx.env as unknown as Env, entryId, 'publish', { tenantScope: armed.publish.tenantScope, ...(armed.publish.scheduledAt ? { scheduledAt: armed.publish.scheduledAt } : {}) })
      await cancelScheduleDO(ctx.env as unknown as Env, entryId, 'unpublish', { tenantScope: armed.unpublish.tenantScope, ...(armed.unpublish.scheduledAt ? { scheduledAt: armed.unpublish.scheduledAt } : {}) })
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
        changes: updated.data as unknown as Record<string, unknown>, // R7 P1: full row (see schedulePublish)
      },
    ],
  }
}

/**
 * Ticket 49 (W6-08 P1, ported from MAIN): resolve which DO partitions hold
 * this entry's arms, from the stored intent rows. Resolution order per
 * transition: stored row scope -> caller scope -> 'global'. Best-effort: a
 * missing method (mocked module) or any throw degrades to caller scope —
 * i.e. the pre-fix behavior, never worse.
 */
type ArmedScopes = {
  publish: { tenantScope: string; scheduledAt?: string | null }
  unpublish: { tenantScope: string; scheduledAt?: string | null }
}

async function resolveArmedScopes(
  db: Parameters<CommandHandler>[0]['db'],
  entryId: string,
  callerScope: string | undefined
): Promise<ArmedScopes> {
  const fallback = callerScope ?? 'global'
  const scopes: ArmedScopes = { publish: { tenantScope: fallback }, unpublish: { tenantScope: fallback } }
  const list = (
    scheduleIntentsRepository as unknown as {
      listIntentsForEntry?: (
        db: Parameters<CommandHandler>[0]['db'],
        entryId: string
      ) => Promise<Array<{ transitionType: string; tenantScope: string; scheduledAt?: string | null }>>
    }
  ).listIntentsForEntry
  if (typeof list !== 'function') return scopes
  try {
    for (const row of await list.call(scheduleIntentsRepository, db, entryId)) {
      if (row.transitionType !== 'publish' && row.transitionType !== 'unpublish') continue
      if (typeof row.tenantScope === 'string' && row.tenantScope.trim().length > 0) {
        scopes[row.transitionType] = { tenantScope: row.tenantScope, scheduledAt: row.scheduledAt ?? null }
      }
    }
  } catch {
    // listIntentsForEntry already degrades internally; this guards a broken
    // partial mock. Fall back to the caller scope.
  }
  return scopes
}

/**
 * Best-effort de-arm of both transitions for an entry whose schedule was
 * superseded by a generic status change (service cleared publishAt/unpublishAt
 * and flagged `scheduleSuperseded`). Mirrors handleCancelSchedule's tail:
 * cancelled intents first (sweeper then never re-arms), then DO cancels, then
 * markDone. Returns true when a scheduler sync is still required (intent write
 * failed or DO cancel threw; intents stay open for the sweeper).
 */
export async function cancelDurableSchedule(
  ctx: {
    db: Parameters<CommandHandler>[0]['db']
    env?: Env
    tenantScope?: string
    actor?: { source?: string }
  },
  entryId: string
): Promise<boolean> {
  let schedulerSyncRequired = false

  let armed: ArmedScopes = {
    publish: { tenantScope: ctx.tenantScope ?? 'global' },
    unpublish: { tenantScope: ctx.tenantScope ?? 'global' },
  }
  try {
    // Ticket 49: read armed partitions BEFORE writing cancelled rows.
    armed = await resolveArmedScopes(ctx.db, entryId, ctx.tenantScope)
    const publishIntentRecorded = await scheduleIntentsRepository.upsertIntent(ctx.db, {
      entryId,
      transitionType: 'publish',
      scheduledAt: null,
      tenantScope: armed.publish.tenantScope,
      status: 'cancelled',
    })
    const unpublishIntentRecorded = await scheduleIntentsRepository.upsertIntent(ctx.db, {
      entryId,
      transitionType: 'unpublish',
      scheduledAt: null,
      tenantScope: armed.unpublish.tenantScope,
      status: 'cancelled',
    })
    if (publishIntentRecorded === false || unpublishIntentRecorded === false) {
      schedulerSyncRequired = true
    }
  } catch (err) {
    schedulerSyncRequired = true
    logger.error('scheduler_cancel_failed_sync_required', {
      error: err instanceof Error ? err.message : String(err),
      entryId,
      retryable: true,
    })
  }

  try {
    if (ctx.env) {
      // W5-08 P1 (MAIN parity): when the scheduler itself fires the
      // transition, the DO alarm holds blockConcurrencyWhile across
      // executeCommand — a stub.fetch('/remove') back into the same
      // partition self-deadlocks until abort. The firing arm is removed by
      // the alarm itself; settle intents only.
      if (ctx.actor?.source !== 'scheduler') {
        await cancelScheduleDO(ctx.env, entryId, 'publish', { tenantScope: armed.publish.tenantScope, ...(armed.publish.scheduledAt ? { scheduledAt: armed.publish.scheduledAt } : {}) })
        await cancelScheduleDO(ctx.env, entryId, 'unpublish', { tenantScope: armed.unpublish.tenantScope, ...(armed.unpublish.scheduledAt ? { scheduledAt: armed.unpublish.scheduledAt } : {}) })
      }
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

  return schedulerSyncRequired
}
