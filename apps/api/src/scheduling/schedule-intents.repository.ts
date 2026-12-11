import { and, asc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { clampCount } from '@/shared/utils/pagination'
import { scheduleIntents } from '@/database/schema/scheduling.schema'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { cancelSchedule as cancelScheduleDO, notifySchedule } from './scheduler.service'

/** Row type inferred from the schedule_intents table. */
export type ScheduleIntentRow = typeof scheduleIntents.$inferSelect

export type ScheduleTransitionType = 'publish' | 'unpublish'
export type ScheduleIntentStatus = 'pending' | 'cancelled' | 'done'

export const SCHEDULE_INTENT_RETRY_DELAY_MS = 5 * 60 * 1000

/**
 * Lease duration for a claimed intent. The claim is an atomic UPDATE that
 * pushes nextAttemptAt into the future (status is preserved so the sweeper
 * can still distinguish pending vs cancelled). Overlapping sweeps — cron
 * and the admin relay endpoint — therefore cannot claim the same intent
 * twice; a crashed sweep's lease expires and the intent is reclaimed.
 */
export const SCHEDULE_INTENT_CLAIM_LEASE_MS = 5 * 60 * 1000

/**
 * Attempts bound for open intents (R7 defect 3). markFailed increments
 * `attempts` with no cap, and claimPending orders by asc(createdAt) with a
 * bounded limit — so permanently-failing rows (e.g. an intent whose every DO
 * call throws) eventually occupy every sweeper slot and starve newer
 * intents. claimPending therefore refuses rows at/above this bound;
 * sweepScheduleIntents logs + meters them (schedule_intent_exhausted /
 * schedule_intents_exhausted_total) so they are visible, not silently
 * skipped. 10 mirrors TRANSITION_MAX_RETRIES on the DO side; at the 5-minute
 * retry delay this spans ~50 minutes of real DO retries.
 */
export const SCHEDULE_INTENT_MAX_ATTEMPTS = 10

/**
 * Completion fence derived from the claim lease.
 *
 * claimPending() leases a row by writing a future `nextAttemptAt`
 * (= now + SCHEDULE_INTENT_CLAIM_LEASE_MS) and returns the leased rows, so
 * `row.nextAttemptAt` on the claim result IS the claim token. A completion
 * write (markDone/markFailed) must carry that token back: the UPDATE then
 * matches only while the claimer still owns the row. If the row was
 * cancelled/rescheduled/re-leased in the meantime the token no longer
 * matches, the UPDATE hits zero rows, and the newer user state survives.
 *
 * - `string`  → fence on `next_attempt_at = token` (atomic lease path).
 * - `null`    → fence on `next_attempt_at IS NULL` (rows that were due with
 *   no lease time when read, incl. claimPending's read-only fallback path).
 * - `undefined` → NO fence. Reserved for callers that never held a claim —
 *   the command handlers (scheduling-handlers.ts) intentionally supersede
 *   any in-flight sweeper row. Do not pass undefined from sweep code.
 */
export type ScheduleIntentClaimFence = string | null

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

/**
 * Durable schedule-intent repository + sweeper.
 *
 * Intent writes are best-effort side effects of the schedule/cancel command
 * handlers (they must never fail the command): every method degrades to a
 * safe no-op on drivers without full query chains.
 */
export const scheduleIntentsRepository = {
  /**
   * Record (or overwrite) the intent for an (entry, transition). Overwrite
   * semantics keep the sweeper from acting on superseded timestamps.
   */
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
      // R7 defect 4: tenant_scope records the DO partition the ARM lives in.
      // A write with NO explicit scope (scopeless cancel / relay sweep) must
      // PRESERVE the stored partition — COALESCE semantics on the UPDATE and
      // on-conflict paths — instead of migrating the row to 'global', which
      // hides a live tenant DO arm from both this cancel and the sweeper.
      // An undefined scope on the INSERT path still defaults to 'global'.
      const hasScopedInput = input.tenantScope !== undefined
      const scope = input.tenantScope ?? 'global'
      if (hasUpdate(db)) {
        const updated = await db
          .update(scheduleIntents)
          .set({
            scheduledAt: input.scheduledAt,
            ...(hasScopedInput ? { tenantScope: scope } : {}),
            status: input.status,
            // Fresh pending/cancelled write = fresh lifecycle: reset the
            // exhaustion counter, or a reschedule after MAX_ATTEMPTS stays
            // invisible to claimPending forever (W5-08).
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
            ...(hasScopedInput ? { tenantScope: scope } : {}),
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
      // UNIQUE race (concurrent upsert won) is benign; anything else is logged
      // but never fails the calling command.
      if (err instanceof Error && /unique|SQLITE_CONSTRAINT/i.test(err.message)) return true
      logger.error('schedule_intent_write_failed', {
        entryId: input.entryId,
        transitionType: input.transitionType,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  /**
   * Mark an intent reconciled.
   * Pass `claimFence` (the `nextAttemptAt` value claimPending() returned for
   * this row) to make the write conditional on still holding the lease:
   * returns false and changes NOTHING if a cancel/reschedule/re-claim landed
   * meanwhile — the newer state survives. Omit it only from command-path
   * callers that never claimed the row (legacy unconditional write).
   */
  async markDone(
    db: Database,
    entryId: string,
    transitionType: ScheduleTransitionType,
    claimFence?: ScheduleIntentClaimFence
  ): Promise<boolean> {
    return applyIntentUpdate(
      db,
      entryId,
      transitionType,
      { status: 'done', nextAttemptAt: null },
      claimFence
    )
  },

  /**
   * Leave an intent open with a backoff after a failed DO call. Fenced like
   * markDone: a stale failure write must not clobber a row another actor
   * has since re-leased or superseded (returns false, row untouched).
   */
  async markFailed(
    db: Database,
    entryId: string,
    transitionType: ScheduleTransitionType,
    claimFence?: ScheduleIntentClaimFence
  ): Promise<boolean> {
    return applyIntentUpdate(
      db,
      entryId,
      transitionType,
      { status: undefined, nextAttemptAt: backoffIso() },
      claimFence
    )
  },

  /**
   * Claim due open intents (pending + cancelled), oldest first, as an
   * ATOMIC lease: a single UPDATE ... WHERE id IN (due rows LIMIT n)
   * RETURNING pushes nextAttemptAt forward by SCHEDULE_INTENT_CLAIM_LEASE_MS
   * (status preserved), so overlapping sweeps cannot double-process an
   * intent. Expired leases are reclaimed automatically.
   * When tenantScope is provided, only that tenant's intents are claimed —
   * tenant users must never be able to act on other tenants' intents.
   * Drivers without update/RETURNING degrade to the legacy plain SELECT.
   * The returned rows carry the lease token in `nextAttemptAt` — pass it as
   * the `claimFence` of markDone/markFailed so completion writes cannot
   * clobber state that changed while the intent was in flight.
   * Rows whose attempts reached SCHEDULE_INTENT_MAX_ATTEMPTS are NOT claimed
   * (starvation fence, R7 defect 3) — see findExhaustedOpen for the visible
   * counterpart of that bound.
   */
  async claimPending(db: Database, requestedLimit = 20, tenantScope?: string): Promise<ScheduleIntentRow[]> {
    if (!hasSelect(db)) return []
    // A negative or NaN drizzle limit emits no LIMIT clause at all, which would
    // let the sweeper claim every due intent in one pass.
    const limit = clampCount(requestedLimit, 20, 100)
    const now = new Date().toISOString()
    const conditions = [
      inArray(scheduleIntents.status, ['pending', 'cancelled']),
      or(isNull(scheduleIntents.nextAttemptAt), lte(scheduleIntents.nextAttemptAt, now)),
      lt(scheduleIntents.attempts, SCHEDULE_INTENT_MAX_ATTEMPTS),
      ...(tenantScope !== undefined ? [eq(scheduleIntents.tenantScope, tenantScope)] : []),
    ]

    // Atomic lease path (real D1 / capable drivers).
    if (hasUpdate(db)) {
      try {
        const dueRows = db
          .select({ id: scheduleIntents.id })
          .from(scheduleIntents)
          .where(and(...conditions))
          .orderBy(asc(scheduleIntents.createdAt))
          .limit(limit)
        // Capability probe: only real drizzle builders expose getSQL().
        // Partial mocks must not even see the lease UPDATE.
        if (typeof (dueRows as unknown as { getSQL?: unknown }).getSQL === 'function') {
          const leaseExpiry = new Date(Date.now() + SCHEDULE_INTENT_CLAIM_LEASE_MS).toISOString()
          const updateChain = db
            .update(scheduleIntents)
            .set({ nextAttemptAt: leaseExpiry, updatedAt: now })
            .where(inArray(scheduleIntents.id, dueRows)) as unknown as {
            returning?: () => Promise<ScheduleIntentRow[]>
          }
          if (typeof updateChain.returning === 'function') {
            const leased = await updateChain.returning()
            // Shape guard: partial mocks resolve returning() with stub rows
            // (e.g. [{ id }]) — fall through to the legacy SELECT for those.
            if (
              Array.isArray(leased) &&
              leased.every(
                (row) =>
                  row &&
                  typeof row.entryId === 'string' &&
                  typeof row.status === 'string'
              )
            ) {
              return leased
            }
          }
        }
      } catch (err) {
        logger.warn('schedule_intent_lease_unsupported_fallback', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const chain = db
      .select()
      .from(scheduleIntents)
      .where(and(...conditions)) as unknown as {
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

  /**
   * Open intents whose attempts reached SCHEDULE_INTENT_MAX_ATTEMPTS — the
   * rows claimPending now refuses (R7 defect 3). Read-only; the sweep reports
   * them so exhaustion is observable instead of silent. Best-effort like the
   * rest of the module: [] on drivers without select and on any error.
   */
  async findExhaustedOpen(
    db: Database,
    requestedLimit = 20,
    tenantScope?: string
  ): Promise<ScheduleIntentRow[]> {
    if (!hasSelect(db)) return []
    const limit = clampCount(requestedLimit, 20, 100)
    try {
      const chain = db
        .select()
        .from(scheduleIntents)
        .where(
          and(
            inArray(scheduleIntents.status, ['pending', 'cancelled']),
            gte(scheduleIntents.attempts, SCHEDULE_INTENT_MAX_ATTEMPTS),
            ...(tenantScope !== undefined ? [eq(scheduleIntents.tenantScope, tenantScope)] : [])
          )
        ) as unknown as {
        orderBy?: (order: unknown) => unknown
        limit?: (n: number) => unknown
        all?: () => Promise<ScheduleIntentRow[]>
      } & PromiseLike<ScheduleIntentRow[]>
      if (!chain) return []
      let rows: ScheduleIntentRow[] = []
      if (typeof chain.orderBy === 'function') {
        const ordered = chain.orderBy(asc(scheduleIntents.createdAt)) as unknown as {
          limit?: (n: number) => unknown
          all?: () => Promise<ScheduleIntentRow[]>
        } & PromiseLike<ScheduleIntentRow[]>
        if (typeof ordered.limit === 'function') {
          const limited = ordered.limit(limit) as unknown as {
            all?: () => Promise<ScheduleIntentRow[]>
          } & PromiseLike<ScheduleIntentRow[]>
          rows = typeof limited.all === 'function' ? await limited.all() : ((await limited) as ScheduleIntentRow[])
        } else if (typeof ordered.all === 'function') {
          rows = (await ordered.all()).slice(0, limit)
        } else {
          rows = ((await ordered) as ScheduleIntentRow[]).slice(0, limit)
        }
      } else if (typeof chain.all === 'function') {
        rows = (await chain.all()).slice(0, limit)
      } else {
        rows = ((await chain) as ScheduleIntentRow[]).slice(0, limit)
      }
      // Mock-driver guard: partial fakes ignore WHERE, so re-apply the
      // bound client-side before anything is reported.
      return rows.filter(
        (row) =>
          row &&
          (row.status === 'pending' || row.status === 'cancelled') &&
          typeof row.attempts === 'number' &&
          row.attempts >= SCHEDULE_INTENT_MAX_ATTEMPTS
      )
    } catch (err) {
      logger.warn('schedule_intent_exhausted_scan_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return []
    }
  },

  /**
   * All intent rows for one entry (both transition types, any status).
   * Used by the durable-cancel path to resolve the DO partition each arm
   * lives in (R7 defect 4) instead of assuming the caller's scope.
   * Best-effort: [] on drivers without select and on any error.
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
}

async function applyIntentUpdate(
  db: Database,
  entryId: string,
  transitionType: ScheduleTransitionType,
  patch: { status?: string; nextAttemptAt: string | null },
  claimFence?: ScheduleIntentClaimFence
): Promise<boolean> {
  if (!hasUpdate(db)) return false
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
    // The claim fence: the lease token claimPending() wrote into
    // next_attempt_at. Only the row the caller actually claimed matches.
    const fenceCondition =
      claimFence === undefined
        ? undefined
        : claimFence === null
          ? isNull(scheduleIntents.nextAttemptAt)
          : eq(scheduleIntents.nextAttemptAt, claimFence)
    const condition = and(
      eq(scheduleIntents.entryId, entryId),
      eq(scheduleIntents.transitionType, transitionType),
      ...(fenceCondition ? [fenceCondition] : [])
    )
    if (chain && typeof chain.where === 'function') {
      const whereChain = chain.where(condition) as unknown as {
        returning?: (cols: { id: typeof scheduleIntents.id }) => Promise<Array<{ id: string }>>
        run?: () => Promise<unknown>
      } & PromiseLike<unknown>
      // Match-count observability: RETURNING tells us whether the fence held.
      if (typeof whereChain.returning === 'function') {
        const updated = await whereChain.returning({ id: scheduleIntents.id })
        if (Array.isArray(updated) && updated.length > 0) return true
        if (claimFence !== undefined) {
          await logFencedOut(db, entryId, transitionType, claimFence)
        }
        return false
      }
      if (typeof (whereChain as { run?: unknown }).run === 'function') {
        await (whereChain as { run: () => Promise<unknown> }).run()
        return true
      }
      await whereChain
      return true
    }
    if (chain && typeof (chain as { run?: unknown }).run === 'function') {
      await (chain as { run: () => Promise<unknown> }).run()
      return true
    }
    await chain
    return true
  } catch (err) {
    logger.error('schedule_intent_update_failed', {
      entryId,
      transitionType,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * A fenced completion matched zero rows. "My update found nothing" is NOT
 * "there was nothing to do": read the row back and classify, so an expected
 * supersession never looks like a failure and a real lost-race never hides.
 *
 * - cancelled/done/missing  → the user's newer decision owns the row.
 *   EXPECTED outcome: the fence did its job. Logged at info level.
 * - still open with a different lease token → another sweep holds (or has
 *   reclaimed) the claim. ALARMING-adjacent: logged at warn, but benign —
 *   the new owner completes it, or the lease expires and it is re-swept.
 * - lookup failure is NOT evidence of absence (commands.repository.ts
 *   precedent): logged separately, never classified as missing.
 */
async function logFencedOut(
  db: Database,
  entryId: string,
  transitionType: ScheduleTransitionType,
  claimFence: ScheduleIntentClaimFence
): Promise<void> {
  let current: { status: string; nextAttemptAt: string | null } | null = null
  let lookupFailed = false
  try {
    if (hasSelect(db)) {
      const chain = (
        db
          .select({
            status: scheduleIntents.status,
            nextAttemptAt: scheduleIntents.nextAttemptAt,
          })
          .from(scheduleIntents)
          .where(
            and(
              eq(scheduleIntents.entryId, entryId),
              eq(scheduleIntents.transitionType, transitionType)
            )
          ) as unknown as { limit?: (n: number) => unknown } & PromiseLike<
          Array<{ status: string; nextAttemptAt: string | null }>
        >
      )
      const rows =
        typeof chain.limit === 'function'
          ? await (chain.limit(1) as PromiseLike<
              Array<{ status: string; nextAttemptAt: string | null }>
            >)
          : await chain
      current = Array.isArray(rows) && rows.length > 0 ? rows[0]! : null
    }
  } catch (err) {
    lookupFailed = true
    logger.warn('schedule_intent_fence_lookup_failed', {
      entryId,
      transitionType,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  if (lookupFailed) return

  const expected =
    current === null || current.status === 'cancelled' || current.status === 'done'
  logger[expected ? 'info' : 'warn']('schedule_intent_completion_fenced_out', {
    entryId,
    transitionType,
    claimFence,
    currentStatus: current?.status ?? 'missing',
    currentNextAttemptAt: current?.nextAttemptAt ?? null,
    expected,
    reason:
      current === null
        ? 'row_missing'
        : current.status === 'done'
          ? 'already_completed_by_other_writer'
          : current.status === 'cancelled'
            ? 'cancelled_or_rescheduled_after_claim'
            : 'claim_superseded_open_row',
  })
}

/**
 * Surface intents past SCHEDULE_INTENT_MAX_ATTEMPTS (see claimPending).
 * logger.error (not warn): these rows are dead-lettered — the DO transition
 * they guard may still be armed and nothing will reconcile them automatically.
 * Never throws, never affects the sweep result.
 */
async function reportExhaustedIntents(db: Database, tenantScope?: string): Promise<void> {
  try {
    const exhausted = await scheduleIntentsRepository.findExhaustedOpen(db, 20, tenantScope)
    for (const row of exhausted) {
      logger.error('schedule_intent_exhausted', {
        entryId: row.entryId,
        transitionType: row.transitionType,
        tenantScope: row.tenantScope,
        scheduledAt: row.scheduledAt,
        status: row.status,
        attempts: row.attempts,
      })
      incrementMetric('schedule_intents_exhausted_total', {
        transition_type: String(row.transitionType),
      })
    }
  } catch {
    // Reporting must not take the sweep down; the claim itself already failed
    // closed (the rows stay unclaimed).
  }
}

export type ScheduleSweepResult = {
  claimed: number
  notified: number
  cancelled: number
  stale: number
  failed: number
}

/**
 * Reconcile open schedule intents against entry timestamps and the DO queue.
 *
 * - cancelled → re-issue the DO cancel (idempotent), then done.
 * - pending/publish → re-notify only if the entry is still scheduled with
 *   the same publishAt; otherwise done (stale).
 * - pending/unpublish → re-notify only if unpublishAt still matches.
 * - missing entry → DO cancel (tenant partition), then done (stale); a lost
 *   cancel keeps the row open so the next sweep re-issues it.
 * DO failures keep the intent open with a backoff. Never throws.
 */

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

export async function sweepScheduleIntents(
  db: Database,
  env: Env,
  opts: { limit?: number; tenantScope?: string } = {}
): Promise<ScheduleSweepResult> {
  const result: ScheduleSweepResult = { claimed: 0, notified: 0, cancelled: 0, stale: 0, failed: 0 }
  if (!env || typeof (env as unknown as { PUBLISH_SCHEDULER?: unknown }).PUBLISH_SCHEDULER === 'undefined') {
    logger.error('schedule_sweep_missing_binding', {})
    return result
  }
  const limit = Math.min(50, Math.max(1, Math.floor(opts.limit ?? 20) || 20))
  let intents: ScheduleIntentRow[]
  try {
    intents = await scheduleIntentsRepository.claimPending(db, limit, opts.tenantScope)
  } catch (err) {
    logger.error('schedule_sweep_claim_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return result
  }
  result.claimed = intents.length

  // Exhausted rows are skipped by claimPending; report them (log + meter) so
  // a permanently-failing intent is an alarm, not an invisible backlog.
  // Gated on claimed > 0: idle sweeps (the steady state, 288/day) skip the
  // otherwise-unconditional scan. Exhausted rows are permanent, so when a
  // later sweep claims work the report still fires.
  if (result.claimed > 0) {
    await reportExhaustedIntents(db, opts.tenantScope)
  }

  for (const intent of intents) {
    const transition = intent.transitionType as ScheduleTransitionType
    try {
      if (intent.status === 'cancelled') {
        // Re-read before disarming either DO arm (W5-08): the claim snapshot
        // can be stale — a reschedule between claim and cancel rewrites the
        // row (pending, nextAttemptAt null) and arms a NEW transition.
        // Cancelling both arms unconditionally would kill that live arm;
        // the fenced markDone below cannot undo a DO cancel already sent.
        if (hasSelect(db)) {
          const current = await db
            .select({
              status: scheduleIntents.status,
              nextAttemptAt: scheduleIntents.nextAttemptAt,
            })
            .from(scheduleIntents)
            .where(
              and(
                eq(scheduleIntents.entryId, intent.entryId),
                eq(scheduleIntents.transitionType, transition)
              )
            )
            .get()
            .catch(() => undefined)
          if (
            !current ||
            current.status !== 'cancelled' ||
            current.nextAttemptAt !== intent.nextAttemptAt
          ) {
            logger.warn('schedule_sweep_cancel_superseded', {
              entryId: intent.entryId,
              transitionType: transition,
              tenantScope: intent.tenantScope,
            })
            result.failed++
            continue
          }
        }
        await cancelScheduleDO(env, intent.entryId, 'publish', { tenantScope: intent.tenantScope })
        await cancelScheduleDO(env, intent.entryId, 'unpublish', { tenantScope: intent.tenantScope })
        const settled = await scheduleIntentsRepository.markDone(
          db,
          intent.entryId,
          transition,
          intent.nextAttemptAt
        )
        if (!settled) {
          logger.warn('schedule_sweep_cancel_settle_fenced_out', {
            entryId: intent.entryId,
            transitionType: transition,
            tenantScope: intent.tenantScope,
          })
          result.failed++
          continue
        }
        result.cancelled++
        continue
      }
      const entry = await entriesRepository.findById(db, intent.entryId, intent.tenantScope)
      if (!entry) {
        // Missing entry ≠ missing work. The entry row is gone, but the
        // transition can still be armed inside the tenant's DO partition
        // (a deleted entry's scheduled publish would otherwise keep firing
        // and retrying against the dead entry). De-arm the DO FIRST; only
        // settle the intent once the cancel is confirmed. A failed cancel
        // leaves the row open with a backoff so the next periodic sweep
        // re-issues it — "could not confirm teardown" never reads as done.
        try {
          await cancelScheduleDO(env, intent.entryId, transition, {
            tenantScope: intent.tenantScope,
          })
        } catch (err) {
          logger.warn('schedule_sweep_missing_entry_teardown_failed', {
            entryId: intent.entryId,
            transitionType: transition,
            tenantScope: intent.tenantScope,
            error: err instanceof Error ? err.message : String(err),
            retryable: true,
          })
          await scheduleIntentsRepository.markFailed(
            db,
            intent.entryId,
            transition,
            intent.nextAttemptAt
          )
          result.failed++
          continue
        }
        const settled = await scheduleIntentsRepository.markDone(
          db,
          intent.entryId,
          transition,
          intent.nextAttemptAt
        )
        if (!settled) {
          // The cancel landed but the fenced completion did not (the row was
          // re-claimed/superseded mid-flight). Do not report it settled; the
          // new owner sees the same missing entry and re-runs the (idempotent)
          // cancel, so the states still converge.
          logger.warn('schedule_sweep_missing_entry_settle_fenced_out', {
            entryId: intent.entryId,
            transitionType: transition,
            tenantScope: intent.tenantScope,
          })
          result.failed++
          continue
        }
        result.stale++
        continue
      }
      const liveTimestamp =
        transition === 'publish'
          ? entry.status === 'scheduled'
            ? entry.publishAt
            : null
          : entry.unpublishAt
      if (!scheduleTimestampsMatch(liveTimestamp, intent.scheduledAt)) {
        // Rescheduled, cancelled, or fired elsewhere — intent superseded.
        // Disarm the DO arm FIRST (W5-08, mirroring the missing-entry
        // branch): settling the intent while the old arm stays queued
        // leaves a zombie transition the DO must abort at fire time. A
        // failed cancel leaves the row open with backoff for the next
        // sweep instead of reading as done.
        try {
          await cancelScheduleDO(env, intent.entryId, transition, {
            tenantScope: intent.tenantScope,
          })
        } catch (err) {
          logger.warn('schedule_sweep_stale_teardown_failed', {
            entryId: intent.entryId,
            transitionType: transition,
            tenantScope: intent.tenantScope,
            error: err instanceof Error ? err.message : String(err),
            retryable: true,
          })
          await scheduleIntentsRepository.markFailed(
            db,
            intent.entryId,
            transition,
            intent.nextAttemptAt
          )
          result.failed++
          continue
        }
        const settled = await scheduleIntentsRepository.markDone(
          db,
          intent.entryId,
          transition,
          intent.nextAttemptAt
        )
        if (!settled) {
          logger.warn('schedule_sweep_stale_settle_fenced_out', {
            entryId: intent.entryId,
            transitionType: transition,
            tenantScope: intent.tenantScope,
          })
          result.failed++
          continue
        }
        result.stale++
        continue
      }
      // Forward the same version-bump metadata the live schedule handler
      // sends (collectionSlug + locales): without it the DO executes the
      // transition but skips kvService.incrementVersion, leaving cached
      // public reads stale after a sweeper-recovered publish/unpublish.
      const metadata: {
        collectionSlug?: string
        locales?: string[]
        tenantScope?: string
      } = { tenantScope: intent.tenantScope }
      if (entry.collectionId) {
        try {
          const collection = await collectionsRepository.findById(
            db,
            entry.collectionId,
            intent.tenantScope
          )
          if (collection?.slug) metadata.collectionSlug = collection.slug
          if (collection?.supportedLocales && collection.supportedLocales.length > 0) {
            metadata.locales = collection.supportedLocales
          }
        } catch (err) {
          // Best-effort: a missing collection lookup must not block the
          // re-notify itself (the DO transition is the durability goal).
          logger.warn('schedule_sweep_collection_lookup_failed', {
            entryId: intent.entryId,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      await notifySchedule(env, intent.entryId, transition, intent.scheduledAt as string, metadata)
      await scheduleIntentsRepository.markDone(db, intent.entryId, transition, intent.nextAttemptAt)
      result.notified++
    } catch (err) {
      logger.error('schedule_sweep_intent_failed', {
        entryId: intent.entryId,
        transitionType: intent.transitionType,
        error: err instanceof Error ? err.message : String(err),
        retryable: true,
      })
      await scheduleIntentsRepository.markFailed(db, intent.entryId, transition, intent.nextAttemptAt)
      result.failed++
    }
  }
  return result
}
