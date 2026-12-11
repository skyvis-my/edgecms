import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entriesService } from '@/entries/entries.service'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { cancelSchedule as cancelScheduleDO, notifySchedule } from '@/scheduling/scheduler.service'
import { scheduleIntentsRepository } from '@/scheduling/schedule-intents.repository'
import { getDeferredWorkScheduler } from '../deferred-work'
import type { CommandHandler } from '../engine'

/**
 * Notify the DO scheduler without adding tail latency when `waitUntil` is
 * available. Falls back to awaiting. Either way errors are isolated: the DB
 * update above is already committed, so a notify failure only logs (the entry
 * keeps its timestamps and a retry still converges).
 */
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
 * Durable cancel of BOTH scheduler transitions for an entry.
 *
 * Returns `true` when the DO cancel could not be confirmed, so callers can
 * surface `schedulerSyncRequired`. The cancelled intents are written BEFORE the
 * best-effort DO calls and only marked done once the DO confirms, so a lost
 * cancel is replayed by the sweeper instead of leaving a phantom publish armed.
 *
 * Shared with the immediate publish/unpublish handlers: any status change that
 * supersedes a scheduled transition must de-arm it, not just rewrite the row.
 */
export async function cancelDurableSchedule(
  ctx: Parameters<CommandHandler>[0],
  entryId: string
): Promise<boolean> {
  // W5-08 P1: when the scheduler itself fires the transition, the DO alarm
  // holds `blockConcurrencyWhile` across executeCommand. A stub.fetch('/remove')
  // back into the same partition self-deadlocks until the fetch aborts (and
  // retries on TimeoutError), stalling every other arm on that partition.
  // The firing transition is already being removed by the alarm; the sibling
  // arm stays queued but its fire-time authority check aborts it because the
  // cancel upserts below nulled its timestamp. Settle intents only.
  const skipDoFetch = ctx.actor?.source === 'scheduler'
  return cancelArmedSchedule(ctx.db, ctx.env, ctx.tenantScope, entryId, { skipDoFetch })
}

/**
 * Which DO partition holds each transition's arm for this entry (R7 defect 4).
 *
 * `tenant_scope` on the intent row records the partition the arm was NOTIFIED
 * into (the schedule handlers write it from ctx.tenantScope). A cancel must
 * de-arm THAT partition: using the caller's scope instead sends /remove to a
 * DO that never held the arm (a scopeless REST/system cancel always hits
 * 'global'), while the tenant DO keeps firing and — because the row was just
 * rewritten to 'global' and marked done — the sweeper never reconciles it.
 * Resolution order per transition: stored row scope → caller scope → 'global'.
 * Best-effort: a missing method (mocked module), driver without select, or any
 * throw degrades to caller scope — i.e. the pre-fix behavior, never worse.
 */
type ArmedScopes = { publish: string; unpublish: string }

async function resolveArmedScopes(
  db: Database,
  entryId: string,
  callerScope: string | undefined
): Promise<ArmedScopes> {
  const fallback = callerScope ?? 'global'
  const scopes: ArmedScopes = { publish: fallback, unpublish: fallback }
  const list = (
    scheduleIntentsRepository as unknown as {
      listIntentsForEntry?: (
        db: Database,
        entryId: string
      ) => Promise<Array<{ transitionType: string; tenantScope: string }>>
    }
  ).listIntentsForEntry
  if (typeof list !== 'function') return scopes
  try {
    for (const row of await list.call(scheduleIntentsRepository, db, entryId)) {
      if (row.transitionType !== 'publish' && row.transitionType !== 'unpublish') continue
      if (typeof row.tenantScope === 'string' && row.tenantScope.trim().length > 0) {
        scopes[row.transitionType] = row.tenantScope
      }
    }
  } catch {
    // listIntentsForEntry already degrades internally; this guards a broken
    // partial mock. Fall back to the caller scope.
  }
  return scopes
}

/**
 * `cancelDurableSchedule` without a CommandContext.
 *
 * The REST entry boundary (entries.controller.ts) owns the same three inputs —
 * db, workerEnv bindings and tenant id — but never builds a command context, and
 * `entries/` must not import the scheduler's durable-cancel helper through a
 * service that itself imports `entriesService` (the module graph here is already
 * cycle-fragile: see the `isValidScheduleAt` note below). This is the single
 * cancel implementation; `cancelDurableSchedule` delegates to it so the command
 * plane and the REST plane cannot drift apart.
 *
 * Policy (deliberate, matches the command path): a DO cancel failure does NOT
 * abort the caller's committed write, and it is NOT swallowed. It logs, leaves
 * the intents open for the sweeper to replay, and returns `true` so the response
 * carries `schedulerSyncRequired` — because the failure mode here is an unwanted
 * publish, so "could not confirm" must never read as "nothing to do".
 */
export async function cancelArmedSchedule(
  db: Database,
  env: Env | undefined,
  tenantScope: string | undefined,
  entryId: string,
  options?: { skipDoFetch?: boolean }
): Promise<boolean> {
  // Read the armed partitions BEFORE writing (the cancel upserts below may
  // create rows; the read is what tells us where the DO arms actually are).
  const armed = await resolveArmedScopes(db, entryId, tenantScope)
  await scheduleIntentsRepository.upsertIntent(db, {
    entryId,
    transitionType: 'publish',
    scheduledAt: null,
    tenantScope: armed.publish,
    status: 'cancelled',
  })
  await scheduleIntentsRepository.upsertIntent(db, {
    entryId,
    transitionType: 'unpublish',
    scheduledAt: null,
    tenantScope: armed.unpublish,
    status: 'cancelled',
  })

  let schedulerSyncRequired = false
  try {
    if (env) {
      if (!options?.skipDoFetch) {
        await cancelScheduleDO(env as unknown as Env, entryId, 'publish', { tenantScope: armed.publish })
        await cancelScheduleDO(env as unknown as Env, entryId, 'unpublish', { tenantScope: armed.unpublish })
      }
      // Only done when the DO confirms: without env there is nothing to
      // confirm against, so the intents stay open for the sweeper. The
      // scheduler-fired path (skipDoFetch) is issued by the DO itself, so
      // confirmation is inherent and the intents settle without a fetch.
      await scheduleIntentsRepository.markDone(db, entryId, 'publish')
      await scheduleIntentsRepository.markDone(db, entryId, 'unpublish')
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

/**
 * Is a schedule timestamp safe to persist and hand to the DO?
 *
 * `publishAt`/`unpublishAt` reach these handlers as unbounded strings: the
 * published payload schemas declare `publishAt: timestamp` with no date format
 * (packages/schemas/src/commands.ts:123-127) and the controller validates the
 * body only as `Record(String, Unknown)`, then the handlers cast
 * `as { publishAt: string }`. A non-parseable value poisons both downstream
 * paths: the DO rejects it at /add but the command still reports success (the
 * notify is detached and swallowed), and the intent row keeps the garbage
 * forever — markFailed only pushes nextAttemptAt, `attempts` has no cap and
 * claimPending orders by createdAt, so poison rows permanently occupy sweeper
 * slots. Semantics intentionally match the DO's own `parseScheduledAtMs`
 * (publish-scheduler.do.ts:121-125 — non-empty string, finite epoch millis), but
 * it is NOT imported from there: that module value-imports
 * `@/commands/engine`, so importing it here makes the registry literal at
 * engine.ts:166 read `handleSchedulePublish` while it is still in its TDZ and
 * the whole module graph fails to load. A shared home for this guard is filed as
 * follow-up; a missing/blank value is rejected rather than defaulted.
 */
function isValidScheduleAt(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false
  return Number.isFinite(new Date(value).getTime())
}

/**
 * Handle schedulePublish command.
 * Validates lifecycle transition, sets publishAt timestamp, transitions to 'scheduled' status,
 * and notifies the Durable Object scheduler.
 */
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

  // Fetch current entry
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

  // Validate lifecycle transition (draft -> scheduled)
  const transition = validateTransition(currentStatus, 'scheduled')
  if (!transition.valid) {
    return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
  }

  // Capture before-state for webhook events
  const before = entryResult.data as unknown as Record<string, unknown>

  // Durable intent FIRST: if the DO notify below is lost, the sweeper
  // re-notifies from this row (see sweepScheduleIntents). Writing the intent
  // before the entry update means a crash between the two writes leaves a
  // reconcilable pending intent (the sweeper marks a timestamp-mismatched
  // intent stale) instead of an armed entry with no intent at all — the
  // toggle order that previously lost arms unrecoverably. If the intent
  // write itself fails, abort before touching the entry: the command is
  // retryable and no partial state exists.
  const publishIntentRecorded = await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'publish',
    scheduledAt: publishAt,
    tenantScope: ctx.tenantScope,
    status: 'pending',
  })
  if (publishIntentRecorded === false) {
    return {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to record the publish schedule intent; the entry was not updated. Retry the command.',
      },
    }
  }

  // Update entry: set status to 'scheduled' and publishAt timestamp
  const result = await entriesService.update(
    ctx.db,
    entryId,
    { status: 'scheduled', publishAt },
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }
  // Notify DO scheduler (non-blocking — failures are logged but don't fail the command)
  // Outbox note: the DB update above is already committed; the DO notify is a
  // best-effort side effect. On notify failure the entry keeps status
  // 'scheduled' with its publishAt/unpublishAt timestamp, so a retry (or the
  // TTL-bounded cache expiry) still converges — never silently mark failed.
  // Deferred via `waitUntil` when available so a slow DO never delays the response.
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

/**
 * Handle scheduleUnpublish command.
 * Sets unpublishAt timestamp on a published entry and notifies the DO scheduler.
 * Entry stays 'published' — unpublish occurs when the alarm fires.
 */
export const handleScheduleUnpublish: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId, unpublishAt } = payload as { entryId: string; unpublishAt: string }

  if (!isValidScheduleAt(unpublishAt)) {
    logger.warn('schedule_unpublish_at_invalid', {
      entryId,
      unpublishAt:
        typeof unpublishAt === 'string' ? unpublishAt.slice(0, 40) : typeof unpublishAt,
    })
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: "'unpublishAt' must be a parseable date string (ISO 8601)",
      },
    }
  }

  // Fetch current entry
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

  // Only published entries can schedule unpublish
  if (currentStatus !== 'published') {
    return {
      success: false,
      error: {
        code: 'INVALID_TRANSITION',
        message: `Can only schedule unpublish for published entries, current status: '${currentStatus}'`,
      },
    }
  }

  // Capture before-state for webhook events
  const before = entryResult.data as unknown as Record<string, unknown>

  // Durable intent FIRST (see handleSchedulePublish): abort before the entry
  // update when the intent cannot be recorded, so a takedown arm is never
  // silently lost while the row keeps serving.
  const unpublishIntentRecorded = await scheduleIntentsRepository.upsertIntent(ctx.db, {
    entryId,
    transitionType: 'unpublish',
    scheduledAt: unpublishAt,
    tenantScope: ctx.tenantScope,
    status: 'pending',
  })
  if (unpublishIntentRecorded === false) {
    return {
      success: false,
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Failed to record the unpublish schedule intent; the entry was not updated. Retry the command.',
      },
    }
  }

  // Update entry: set unpublishAt timestamp. Include status:'published'
  // so the service applies its same-status CAS — a concurrent unpublishNow
  // between the check above and this write must miss CAS instead of leaving
  // unpublishAt (plus intent/arm) on a draft (W5-08 P3).
  const result = await entriesService.update(
    ctx.db,
    entryId,
    { unpublishAt, status: 'published' },
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }
  // Outbox note: DB update committed; DO notify best-effort, entry keeps its timestamps on failure (retryable).
  // Deferred via `waitUntil` when available so a slow DO never delays the response.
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

/**
 * Handle cancelSchedule command.
 * Clears publishAt/unpublishAt timestamps and transitions scheduled entries back to draft.
 */
export const handleCancelSchedule: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId } = payload as { entryId: string }

  // Fetch current entry
  const entryResult = await entriesService.findById(ctx.db, entryId, ctx.tenantScope)
  if (!entryResult.success) {
    return { success: false, error: entryResult.error }
  }

  const currentStatus = entryResult.data.status

  // Capture before-state for webhook events
  const before = entryResult.data as unknown as Record<string, unknown>

  // Determine new status and what to clear
  const updates: Record<string, unknown> = { publishAt: null, unpublishAt: null }

  if (currentStatus === 'scheduled') {
    // Validate transition back to draft
    const transition = validateTransition(currentStatus, 'draft')
    if (!transition.valid) {
      return { success: false, error: { code: 'INVALID_TRANSITION', message: transition.error } }
    }
    updates.status = 'draft'
  }
  // For published entries with unpublishAt, just clear the unpublishAt (status stays published)

  const result = await entriesService.update(
    ctx.db,
    entryId,
    updates,
    ctx.actor.userId,
    optimisticVersion,
    ctx.tenantScope
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // Durable cancel intents first: if the DO cancel below is lost, the
  // sweeper re-issues it (prevents phantom publish after cancel).
  // Fence: surface schedulerSyncRequired so callers/sweepers reconcile publishAt
  // vs DO queue (prevents phantom publish after cancel when the DO call is lost).
  const schedulerSyncRequired = await cancelDurableSchedule(ctx, entryId)

  return {
    success: true,
    data: {
      ...(result.data as unknown as Record<string, unknown>),
      // Only present when the DO cancel was lost (sweeper must reconcile).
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
