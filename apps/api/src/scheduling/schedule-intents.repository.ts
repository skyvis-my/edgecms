import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { scheduleIntents } from '@/database/schema/scheduling.schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { cancelSchedule as cancelScheduleDO, notifySchedule } from './scheduler.service'

type ScheduleIntentRow = typeof scheduleIntents.$inferSelect

type ScheduleTransitionType = 'publish' | 'unpublish'
type ScheduleIntentStatus = 'pending' | 'cancelled' | 'done'

const SCHEDULE_INTENT_RETRY_DELAY_MS = 5 * 60 * 1000

function backoffIso(): string {
  return new Date(Date.now() + SCHEDULE_INTENT_RETRY_DELAY_MS).toISOString()
}

function hasInsert(db: Database): boolean {
  return typeof (db as unknown as { insert?: unknown }).insert === 'function'
}

function hasSelect(db: Database): boolean {
  return typeof (db as unknown as { select?: unknown }).select === 'function'
}

function hasUpdate(db: Database): boolean {
  return typeof (db as unknown as { update?: unknown }).update === 'function'
}

export const scheduleIntentsRepository = {
  async upsertIntent(
    db: Database,
    input: {
      entryId: string
      transitionType: ScheduleTransitionType
      scheduledAt: string | null
      tenantScope?: string
      status: Extract<ScheduleIntentStatus, 'pending' | 'cancelled'>
    }
  ): Promise<boolean> {
    try {
      if (!hasUpdate(db) && !hasInsert(db)) return true
      const now = new Date().toISOString()
      const scope = input.tenantScope ?? 'global'
      if (hasUpdate(db)) {
        const updated = await db
          .update(scheduleIntents)
          .set({
            scheduledAt: input.scheduledAt,
            tenantScope: scope,
            status: input.status,
            // Fresh write = fresh lifecycle: reset the failure counter the
            // same way the INSERT path does (ticket 39, MAIN W5-08 parity).
            attempts: 0,
            nextAttemptAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(scheduleIntents.entryId, input.entryId),
              eq(scheduleIntents.transitionType, input.transitionType)
            )
          )
          .returning({ id: scheduleIntents.id })
          .catch(() => [] as Array<{ id: string }>)
        if (updated.length > 0) return true
      }
      if (!hasInsert(db)) return true
      const builder = db.insert(scheduleIntents).values({
        id: crypto.randomUUID(),
        entryId: input.entryId,
        transitionType: input.transitionType,
        scheduledAt: input.scheduledAt,
        tenantScope: scope,
        status: input.status,
        attempts: 0,
        nextAttemptAt: null,
        createdAt: now,
        updatedAt: now,
      }) as unknown as {
        onConflictDoUpdate?: (args: unknown) => Promise<unknown>
      } & PromiseLike<unknown>
      if (builder && typeof builder.onConflictDoUpdate === 'function') {
        await builder.onConflictDoUpdate({
          target: [scheduleIntents.entryId, scheduleIntents.transitionType],
          set: {
            scheduledAt: input.scheduledAt,
            tenantScope: scope,
            status: input.status,
            attempts: 0,
            nextAttemptAt: null,
            updatedAt: now,
          },
        })
        return true
      }
      await builder
      return true
    } catch (err) {
      if (err instanceof Error && /unique|SQLITE_CONSTRAINT/i.test(err.message)) return true
      logger.error('schedule_intent_write_failed', {
        entryId: input.entryId,
        transitionType: input.transitionType,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  async markDone(db: Database, entryId: string, transitionType: ScheduleTransitionType): Promise<void> {
    await applyIntentUpdate(db, entryId, transitionType, { status: 'done', nextAttemptAt: null })
  },

  async markFailed(db: Database, entryId: string, transitionType: ScheduleTransitionType): Promise<void> {
    await applyIntentUpdate(db, entryId, transitionType, {
      status: undefined,
      nextAttemptAt: backoffIso(),
    })
  },


  /**
   * Ticket 49 (W6-08 P1, ported from MAIN): every intent row for an entry.
   * The cancel path reads the ARMED partitions from these stored scopes
   * before writing cancelled rows, so a scopeless/REST/system cancel still
   * de-arms the tenant DO partition that actually holds the arm.
   */
  async listIntentsForEntry(
    db: Database,
    entryId: string
  ): Promise<Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status'>>> {
    if (!hasSelect(db)) return []
    try {
      const chain = db
        .select({
          transitionType: scheduleIntents.transitionType,
          tenantScope: scheduleIntents.tenantScope,
          status: scheduleIntents.status,
        })
        .from(scheduleIntents)
        .where(eq(scheduleIntents.entryId, entryId)) as unknown as {
        all?: () => Promise<Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status'>>>
      } & PromiseLike<Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status'>>>
      if (!chain) return []
      if (typeof chain.all === 'function') return await chain.all()
      return (await chain) as Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status'>>
    } catch (err) {
      logger.warn('schedule_intent_list_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
      return []
    }
  },

  async claimPending(
    db: Database,
    limit = 20,
    tenantScope?: string
  ): Promise<ScheduleIntentRow[]> {
    if (!hasSelect(db)) return []
    const now = new Date().toISOString()
    const chain = db
      .select()
      .from(scheduleIntents)
      .where(
        and(
          inArray(scheduleIntents.status, ['pending', 'cancelled']),
          or(isNull(scheduleIntents.nextAttemptAt), lte(scheduleIntents.nextAttemptAt, now)),
          // When tenantScope is provided, only that tenant's intents are
          // claimed — a tenant-scoped sweep must never notify/cancel/markDone
          // another tenant's intents. Omitted = unscoped (super-admin only).
          ...(tenantScope !== undefined ? [eq(scheduleIntents.tenantScope, tenantScope)] : [])
        )
      ) as unknown as {
      orderBy?: (order: unknown) => unknown
      limit?: (n: number) => unknown
      all?: () => Promise<ScheduleIntentRow[]>
    } & PromiseLike<ScheduleIntentRow[]>
    if (!chain) return []
    if (typeof chain.orderBy === 'function') {
      const ordered = chain.orderBy(asc(scheduleIntents.createdAt)) as unknown as {
        limit?: (n: number) => unknown
        all?: () => Promise<ScheduleIntentRow[]>
      } & PromiseLike<ScheduleIntentRow[]>
      if (typeof ordered.limit === 'function') {
        const limited = ordered.limit(limit) as unknown as {
          all?: () => Promise<ScheduleIntentRow[]>
        } & PromiseLike<ScheduleIntentRow[]>
        if (typeof limited.all === 'function') return limited.all()
        return (await limited) as ScheduleIntentRow[]
      }
      if (typeof ordered.all === 'function') return (await ordered.all()).slice(0, limit)
      return ((await ordered) as ScheduleIntentRow[]).slice(0, limit)
    }
    if (typeof chain.all === 'function') return (await chain.all()).slice(0, limit)
    return ((await chain) as ScheduleIntentRow[]).slice(0, limit)
  },
}

async function applyIntentUpdate(
  db: Database,
  entryId: string,
  transitionType: ScheduleTransitionType,
  patch: { status?: string; nextAttemptAt: string | null }
): Promise<void> {
  if (!hasUpdate(db)) return
  try {
    const setValues: Record<string, unknown> = {
      attempts: sql`${scheduleIntents.attempts} + 1`,
      updatedAt: new Date().toISOString(),
      nextAttemptAt: patch.nextAttemptAt,
    }
    if (patch.status !== undefined) setValues.status = patch.status
    const chain = (
      (db as unknown as { update: (table: typeof scheduleIntents) => {
        set: (values: Record<string, unknown>) => unknown
      } }).update
    )(scheduleIntents).set(setValues) as unknown as {
      where?: (cond: unknown) => Promise<unknown> | unknown
      run?: () => Promise<unknown>
    } & PromiseLike<unknown>
    const condition = and(
      eq(scheduleIntents.entryId, entryId),
      eq(scheduleIntents.transitionType, transitionType)
    )
    if (chain && typeof chain.where === 'function') {
      await chain.where(condition)
      return
    }
    if (chain && typeof (chain as { run?: unknown }).run === 'function') {
      await (chain as { run: () => Promise<unknown> }).run()
      return
    }
    await chain
  } catch (err) {
    logger.error('schedule_intent_update_failed', {
      entryId,
      transitionType,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

export type ScheduleSweepResult = {
  claimed: number
  notified: number
  cancelled: number
  stale: number
  failed: number
}

type IntentOutcome = 'cancelled' | 'stale' | 'notified'

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function hasSchedulerBinding(env: Env | undefined): boolean {
  return (
    Boolean(env) &&
    typeof (env as unknown as { PUBLISH_SCHEDULER?: unknown }).PUBLISH_SCHEDULER !== 'undefined'
  )
}

function clampSweepLimit(limit: number | undefined): number {
  return Math.min(50, Math.max(1, Math.floor(limit ?? 20) || 20))
}

/** Epoch-millis timestamp equality for the sweeper's stale check: writers
 * store the payload string verbatim on both entry and intent today, but
 * ISO formats ('...Z' vs '...+00:00') for the same instant must not read
 * as a reschedule (W5-08 P3). Identical strings always match; unparsable
 * values fall back to string equality. */
function scheduleTimestampsMatch(a: string | null, b: string | null): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  const am = Date.parse(a)
  const bm = Date.parse(b)
  return Number.isFinite(am) && Number.isFinite(bm) && am === bm
}

function entryTimestampFor(entry: EntryRow, transition: ScheduleTransitionType): string | null {
  if (transition !== 'publish') return entry.unpublishAt
  return entry.status === 'scheduled' ? entry.publishAt : null
}

async function processIntent(
  db: Database,
  env: Env,
  intent: ScheduleIntentRow,
  transition: ScheduleTransitionType
): Promise<IntentOutcome> {
  if (intent.status === 'cancelled') {
    // Re-read before disarming either arm (ticket 39, MAIN W5-08 parity):
    // a reschedule between claim and cancel rewrites the row to 'pending'
    // and arms a NEW transition — cancelling both arms unconditionally
    // would kill that live arm. Fork claimPending carries no lease token,
    // so the status re-read is the available fence. Superseded rows are
    // left for the next sweep (counted 'stale', never settled here).
    if (hasSelect(db)) {
      const current = await db
        .select({ status: scheduleIntents.status })
        .from(scheduleIntents)
        .where(
          and(
            eq(scheduleIntents.entryId, intent.entryId),
            eq(scheduleIntents.transitionType, transition)
          )
        )
        .get()
        .catch(() => undefined)
      if (current && current.status !== 'cancelled') {
        logger.warn('schedule_sweep_cancel_superseded', {
          entryId: intent.entryId,
          transitionType: transition,
          tenantScope: intent.tenantScope,
        })
        return 'stale'
      }
    }
    await cancelScheduleDO(env, intent.entryId, 'publish')
    await cancelScheduleDO(env, intent.entryId, 'unpublish')
    await scheduleIntentsRepository.markDone(db, intent.entryId, transition)
    return 'cancelled'
  }
  const entry = await entriesRepository.findById(db, intent.entryId, intent.tenantScope)
  if (!entry) {
    // De-arm first (parity with MAIN sweeper): a deleted entry's arm must
    // not keep firing against the dead row. A cancel failure throws into
    // the sweep catch (markFailed + backoff) instead of settling 'done'.
    await cancelScheduleDO(env, intent.entryId, transition)
    await scheduleIntentsRepository.markDone(db, intent.entryId, transition)
    return 'stale'
  }
  if (!scheduleTimestampsMatch(entryTimestampFor(entry, transition), intent.scheduledAt)) {
    // Superseded intent: disarm the stale DO arm BEFORE settling, so no
    // zombie transition remains queued (ticket 39). Cancel failure throws
    // into the sweep catch and leaves the row open for the next sweep.
    await cancelScheduleDO(env, intent.entryId, transition)
    await scheduleIntentsRepository.markDone(db, intent.entryId, transition)
    return 'stale'
  }
  await notifySchedule(env, intent.entryId, transition, intent.scheduledAt as string, {
    tenantScope: intent.tenantScope,
  })
  await scheduleIntentsRepository.markDone(db, intent.entryId, transition)
  return 'notified'
}

export async function sweepScheduleIntents(
  db: Database,
  env: Env,
  opts: { limit?: number; tenantScope?: string } = {}
): Promise<ScheduleSweepResult> {
  const result: ScheduleSweepResult = { claimed: 0, notified: 0, cancelled: 0, stale: 0, failed: 0 }
  if (!hasSchedulerBinding(env)) {
    logger.error('schedule_sweep_missing_binding', {})
    return result
  }
  let intents: ScheduleIntentRow[]
  try {
    intents = await scheduleIntentsRepository.claimPending(db, clampSweepLimit(opts.limit), opts.tenantScope)
  } catch (err) {
    logger.error('schedule_sweep_claim_failed', { error: errorMessage(err) })
    return result
  }
  result.claimed = intents.length

  for (const intent of intents) {
    const transition = intent.transitionType as ScheduleTransitionType
    try {
      result[await processIntent(db, env, intent, transition)]++
    } catch (err) {
      logger.error('schedule_sweep_intent_failed', {
        entryId: intent.entryId,
        transitionType: intent.transitionType,
        error: errorMessage(err),
        retryable: true,
      })
      await scheduleIntentsRepository.markFailed(db, intent.entryId, transition)
      result.failed++
    }
  }
  return result
}
