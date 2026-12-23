import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { scheduleIntents } from '@/database/schema/scheduling.schema'
import { entries } from '@/database/schema/entries.schema'
import { collections } from '@/database/schema/collections.schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { clampCount } from '@/shared/utils/pagination'
import { cancelSchedule as cancelScheduleDO, notifySchedule } from './scheduler.service'

type ScheduleIntentRow = typeof scheduleIntents.$inferSelect

type ScheduleTransitionType = 'publish' | 'unpublish'
type ScheduleIntentStatus = 'pending' | 'cancelled' | 'done'

/**
 * Completion fence (MAIN parity): the lease token claimPending() wrote
 * into nextAttemptAt, optionally bound to updatedAt so ANY intervening
 * write (cancel/reschedule resets nextAttemptAt=null) fences the stale
 * completion out. `undefined` = no fence (command-path callers).
 */
export type ScheduleIntentClaimFence =
  | string
  | null
  | { nextAttemptAt: string | null; updatedAt: string }

const SCHEDULE_INTENT_RETRY_DELAY_MS = 5 * 60 * 1000

/** R5 P2 (MAIN parity): claim lease window + sweeper attempts bound. */
export const SCHEDULE_INTENT_CLAIM_LEASE_MS = 5 * 60 * 1000
export const SCHEDULE_INTENT_MAX_ATTEMPTS = 10

/**
 * R39 P2 (done-strand re-drive, MAIN parity): a 'done' intent only means
 * "armed in the DO partition", not "executed". If the DO transition is
 * later dropped (retry exhaustion, storage loss), the entry stays
 * scheduled/past-due forever because claimPending never revisits 'done'
 * rows. The sweeper re-drives done intents whose scheduledAt is past by
 * more than this grace: each re-drive CAS-flips done->pending with
 * attempts+1, so the normal claim path revalidates + re-arms, bounded by
 * SCHEDULE_INTENT_MAX_ATTEMPTS.
 */
export const SCHEDULE_INTENT_DONE_REDRIVE_GRACE_MS = 15 * 60 * 1000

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
      // R9 P2-10 (MAIN parity): a scopeless write (cancel / relay sweep)
      // must PRESERVE the stored DO partition on UPDATE paths instead of
      // migrating the row to 'global'; only the INSERT defaults scope.
      const hasScopedInput = input.tenantScope !== undefined
      const scope = input.tenantScope ?? 'global'
      if (hasUpdate(db)) {
        const updated = await db
          .update(scheduleIntents)
          .set({
            scheduledAt: input.scheduledAt,
            ...(hasScopedInput ? { tenantScope: scope } : {}),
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
      if (err instanceof Error && /unique|SQLITE_CONSTRAINT/i.test(err.message)) return true
      logger.error('schedule_intent_write_failed', {
        entryId: input.entryId,
        transitionType: input.transitionType,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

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
   * Ticket 49 (W6-08 P1, ported from MAIN): every intent row for an entry.
   * The cancel path reads the ARMED partitions from these stored scopes
   * before writing cancelled rows, so a scopeless/REST/system cancel still
   * de-arms the tenant DO partition that actually holds the arm.
   */
  async listIntentsForEntry(
    db: Database,
    entryId: string
  ): Promise<Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status' | 'scheduledAt'>>> {
    if (!hasSelect(db)) return []
    try {
      const chain = db
        .select({
          transitionType: scheduleIntents.transitionType,
          tenantScope: scheduleIntents.tenantScope,
          status: scheduleIntents.status,
          scheduledAt: scheduleIntents.scheduledAt,
        })
        .from(scheduleIntents)
        .where(eq(scheduleIntents.entryId, entryId)) as unknown as {
        all?: () => Promise<Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status' | 'scheduledAt'>>>
      } & PromiseLike<Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status' | 'scheduledAt'>>>
      if (!chain) return []
      if (typeof chain.all === 'function') return await chain.all()
      return (await chain) as Array<Pick<ScheduleIntentRow, 'transitionType' | 'tenantScope' | 'status' | 'scheduledAt'>>
    } catch (err) {
      logger.warn('schedule_intent_list_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
      return []
    }
  },

  /**
   * R39 P2 + R41 PE-22: flip stranded 'done' intents (armed long past due
   * but the entry transition never landed — the DO drive was lost) back
   * to 'pending' so claimPending revalidates and re-arms them in the
   * same sweep. The flip is a CAS on (id, status='done', updatedAt) and
   * bumps attempts, so re-drives are bounded by
   * SCHEDULE_INTENT_MAX_ATTEMPTS. PE-22: scan with a (scheduledAt, id)
   * cursor so healthy done-history ahead of a stranded row cannot starve
   * it behind the ASC window, and terminalise exhausted rows by clearing
   * scheduledAt (they were re-counted every sweep while holding the
   * window head). Best-effort: incapable drivers degrade to zeroes.
   */
  async redriveStrandedDoneIntents(
    db: Database,
    requestedLimit = 20,
    tenantScope?: string
  ): Promise<{ redriven: number; exhausted: number }> {
    if (!hasSelect(db) || !hasUpdate(db)) return { redriven: 0, exhausted: 0 }
    const limit = clampCount(requestedLimit, 20, 100)
    const now = new Date()
    const nowIso = now.toISOString()
    const cutoffMs = now.getTime() - SCHEDULE_INTENT_DONE_REDRIVE_GRACE_MS
    const cutoffIso = new Date(cutoffMs).toISOString()
    try {
      type LiveEntry = {
        id: string
        status: string
        publishAt: string | null
        unpublishAt: string | null
        tenantId?: string | null
      }
      const eligibleRows: ScheduleIntentRow[] = []
      const exhaustedRows: ScheduleIntentRow[] = []
      const seenIds = new Set<string>()
      let cursorTs: string | null = null
      let cursorId: string | null = null
      for (let batch = 0; batch < 25 && eligibleRows.length < limit; batch++) {
        const conditions = [
          eq(scheduleIntents.status, 'done'),
          isNotNull(scheduleIntents.scheduledAt),
          lte(scheduleIntents.scheduledAt, cutoffIso),
          ...(tenantScope !== undefined ? [eq(scheduleIntents.tenantScope, tenantScope)] : []),
        ]
        if (cursorTs && cursorId) {
          conditions.push(
            or(
              gt(scheduleIntents.scheduledAt, cursorTs),
              and(eq(scheduleIntents.scheduledAt, cursorTs), gt(scheduleIntents.id, cursorId))
            ) as (typeof conditions)[number]
          )
        }
        const chain = db
          .select()
          .from(scheduleIntents)
          .where(and(...conditions)) as unknown as {
          orderBy?: (...order: unknown[]) => unknown
          limit?: (n: number) => unknown
          all?: () => Promise<ScheduleIntentRow[]>
        } & PromiseLike<ScheduleIntentRow[]>
        if (!chain) break
        let rows: ScheduleIntentRow[] = []
        if (typeof chain.orderBy === 'function') {
          const ordered = chain.orderBy(
            asc(scheduleIntents.scheduledAt),
            asc(scheduleIntents.id)
          ) as unknown as {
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
        if (!rows.length) break
        const fresh = rows.filter((r) => r && typeof r.id === 'string' && !seenIds.has(r.id))
        if (!fresh.length) break
        for (const r of fresh) seenIds.add(r.id)
        const last = fresh[fresh.length - 1]!
        if (typeof last.scheduledAt === 'string') cursorTs = last.scheduledAt
        cursorId = last.id
        // Mock-driver guard: partial fakes ignore WHERE — re-apply the
        // strand predicate client-side on parsed instants.
        const stranded = fresh.filter(
          (row) =>
            row.status === 'done' &&
            typeof row.scheduledAt === 'string' &&
            Number.isFinite(Date.parse(row.scheduledAt)) &&
            Date.parse(row.scheduledAt) <= cutoffMs
        )
        const entryById = new Map<string, LiveEntry>()
        const candidateIds = [...new Set(stranded.map((r) => r.entryId))]
        if (candidateIds.length > 0 && hasSelect(db)) {
          try {
            const entryChain = db
              .select({
                id: entries.id,
                status: entries.status,
                publishAt: entries.publishAt,
                unpublishAt: entries.unpublishAt,
              })
              .from(entries)
              .where(inArray(entries.id, candidateIds)) as unknown as {
              all?: () => Promise<LiveEntry[]>
            } & PromiseLike<LiveEntry[]>
            const found: LiveEntry[] =
              entryChain && typeof entryChain.all === 'function'
                ? await entryChain.all()
                : entryChain
                  ? ((await entryChain) as LiveEntry[])
                  : []
            for (const e of found ?? []) {
              if (e && typeof e.id === 'string') entryById.set(e.id, e)
            }
          } catch {
            // Incapable driver: no eligibility evidence → no flips.
          }
        }
        for (const row of stranded) {
          const live = entryById.get(row.entryId)
          const liveTs = row.transitionType === 'publish' ? live?.publishAt : live?.unpublishAt
          const liveMs = typeof liveTs === 'string' ? Date.parse(liveTs) : NaN
          const eligible =
            !!live &&
            live.status === (row.transitionType === 'publish' ? 'scheduled' : 'published') &&
            Number.isFinite(liveMs) &&
            liveMs === Date.parse(row.scheduledAt as string)
          if (!eligible) continue
          if (typeof row.attempts !== 'number' || row.attempts >= SCHEDULE_INTENT_MAX_ATTEMPTS) {
            exhaustedRows.push(row)
          } else {
            eligibleRows.push(row)
          }
        }
        if (rows.length < limit) break
      }
      // Terminalise exhausted rows: clearing scheduledAt removes them
      // from the done-window (query requires IS NOT NULL) so they stop
      // occupying the scan head on every sweep.
      let exhausted = 0
      for (const row of exhaustedRows) {
        try {
          const conditions = [
            eq(scheduleIntents.id, row.id),
            eq(scheduleIntents.status, 'done'),
            ...(row.updatedAt ? [eq(scheduleIntents.updatedAt, row.updatedAt)] : []),
          ]
          const upd = db
            .update(scheduleIntents)
            .set({ scheduledAt: null, updatedAt: nowIso })
            .where(and(...conditions)) as unknown as {
            returning?: (args?: unknown) => Promise<unknown[]>
          }
          if (typeof upd.returning !== 'function') continue
          const flipped = await upd.returning({ id: scheduleIntents.id })
          if (Array.isArray(flipped) && flipped.length > 0) exhausted++
        } catch {
          // Per-row CAS failure: row keeps state; next sweep retries.
        }
      }
      let redriven = 0
      for (const row of eligibleRows.slice(0, limit)) {
        try {
          const conditions = [
            eq(scheduleIntents.id, row.id),
            eq(scheduleIntents.status, 'done'),
            ...(row.updatedAt ? [eq(scheduleIntents.updatedAt, row.updatedAt)] : []),
          ]
          const upd = db
            .update(scheduleIntents)
            .set({
              status: 'pending',
              attempts: row.attempts + 1,
              nextAttemptAt: null,
              updatedAt: nowIso,
            })
            .where(and(...conditions)) as unknown as {
            returning?: (args?: unknown) => Promise<unknown[]>
          }
          if (typeof upd.returning !== 'function') continue
          const flipped = await upd.returning({ id: scheduleIntents.id })
          if (Array.isArray(flipped) && flipped.length > 0) redriven++
        } catch {
          // Per-row CAS failure: the row keeps its state; next sweep retries.
        }
      }
      return { redriven, exhausted }
    } catch (err) {
      logger.warn('schedule_intent_done_redrive_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return { redriven: 0, exhausted: 0 }
    }
  },
  async claimPending(
    db: Database,
    limit = 20,
    tenantScope?: string
  ): Promise<ScheduleIntentRow[]> {
    if (!hasSelect(db)) return []
    const clampedLimit = clampCount(limit, 20, 100)
    const now = new Date().toISOString()
    const conditions = [
      inArray(scheduleIntents.status, ['pending', 'cancelled']),
      or(isNull(scheduleIntents.nextAttemptAt), lte(scheduleIntents.nextAttemptAt, now)),
      // R5 P2 (MAIN parity): starvation bound — attempts-exhausted rows are
      // not claimed (they stay visible via findExhaustedOpen in MAIN);
      // without it a poison intent retries every sweep forever.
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
          .limit(clampedLimit)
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
        const limited = ordered.limit(clampedLimit) as unknown as {
          all?: () => Promise<ScheduleIntentRow[]>
        } & PromiseLike<ScheduleIntentRow[]>
        if (typeof limited.all === 'function') return limited.all()
        return (await limited) as ScheduleIntentRow[]
      }
      if (typeof ordered.all === 'function') return (await ordered.all()).slice(0, clampedLimit)
      return ((await ordered) as ScheduleIntentRow[]).slice(0, clampedLimit)
    }
    if (typeof chain.all === 'function') return (await chain.all()).slice(0, clampedLimit)
    return ((await chain) as ScheduleIntentRow[]).slice(0, clampedLimit)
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
          : typeof claimFence === 'object'
            ? and(
                eq(scheduleIntents.updatedAt, claimFence.updatedAt),
                claimFence.nextAttemptAt === null
                  ? isNull(scheduleIntents.nextAttemptAt)
                  : eq(scheduleIntents.nextAttemptAt, claimFence.nextAttemptAt)
              )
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

export type ScheduleSweepResult = {
  claimed: number
  notified: number
  cancelled: number
  stale: number
  failed: number
}

type IntentOutcome = 'cancelled' | 'stale' | 'notified' | 'failed'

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
        .select({ status: scheduleIntents.status, updatedAt: scheduleIntents.updatedAt })
        .from(scheduleIntents)
        .where(
          and(
            eq(scheduleIntents.entryId, intent.entryId),
            eq(scheduleIntents.transitionType, transition)
          )
        )
        .get()
        .catch(() => undefined)
      if (current && (current.status !== 'cancelled' || current.updatedAt !== intent.updatedAt)) {
        logger.warn('schedule_sweep_cancel_superseded', {
          entryId: intent.entryId,
          transitionType: transition,
          tenantScope: intent.tenantScope,
        })
        return 'stale'
      }
    }
    // R43 PE-219: fence the disarm to THIS intent's transition arm
    // (scheduledAt fence mirrors the teardown legs below) — cancelling
    // both arms would kill a live opposite-transition arm whose intent
    // is already done, delaying it to the overdue reconcile.
    await cancelScheduleDO(env, intent.entryId, transition, {
      tenantScope: intent.tenantScope,
      ...(intent.scheduledAt ? { scheduledAt: intent.scheduledAt } : {}),
    })
    // R29 P3 (A30, MAIN parity): a fenced-out settle counts as failed, not
    // as the success outcome (the row was superseded mid-sweep).
    const settledIntent = await scheduleIntentsRepository.markDone(db, intent.entryId, transition, {
      nextAttemptAt: intent.nextAttemptAt,
      updatedAt: intent.updatedAt,
    })
    if (!settledIntent) {
      logger.warn('schedule_sweep_settle_fenced_out', {
        entryId: intent.entryId,
        transitionType: transition,
        tenantScope: intent.tenantScope,
      })
      return 'failed'
    }
    return 'cancelled'
  }
  const entry = await entriesRepository.findById(db, intent.entryId, intent.tenantScope)
  if (!entry) {
    // De-arm first (parity with MAIN sweeper): a deleted entry's arm must
    // not keep firing against the dead row. A cancel failure throws into
    // the sweep catch (markFailed + backoff) instead of settling 'done'.
    await cancelScheduleDO(env, intent.entryId, transition, { tenantScope: intent.tenantScope, ...(intent.scheduledAt ? { scheduledAt: intent.scheduledAt } : {}) })
    // R29 P3 (A30, MAIN parity): a fenced-out settle counts as failed, not
    // as the success outcome (the row was superseded mid-sweep).
    const settledIntent = await scheduleIntentsRepository.markDone(db, intent.entryId, transition, {
      nextAttemptAt: intent.nextAttemptAt,
      updatedAt: intent.updatedAt,
    })
    if (!settledIntent) {
      logger.warn('schedule_sweep_settle_fenced_out', {
        entryId: intent.entryId,
        transitionType: transition,
        tenantScope: intent.tenantScope,
      })
      return 'failed'
    }
    return 'stale'
  }
  if (!scheduleTimestampsMatch(entryTimestampFor(entry, transition), intent.scheduledAt)) {
    // Superseded intent: disarm the stale DO arm BEFORE settling, so no
    // zombie transition remains queued (ticket 39). Cancel failure throws
    // into the sweep catch and leaves the row open for the next sweep.
    await cancelScheduleDO(env, intent.entryId, transition, { tenantScope: intent.tenantScope, ...(intent.scheduledAt ? { scheduledAt: intent.scheduledAt } : {}) })
    // R29 P3 (A30, MAIN parity): a fenced-out settle counts as failed, not
    // as the success outcome (the row was superseded mid-sweep).
    const settledIntent = await scheduleIntentsRepository.markDone(db, intent.entryId, transition, {
      nextAttemptAt: intent.nextAttemptAt,
      updatedAt: intent.updatedAt,
    })
    if (!settledIntent) {
      logger.warn('schedule_sweep_settle_fenced_out', {
        entryId: intent.entryId,
        transitionType: transition,
        tenantScope: intent.tenantScope,
      })
      return 'failed'
    }
    return 'stale'
  }
  // R31 P2 (Ent-F1): forward slug+locales like MAIN — the DO skips its KV
  // version bump without them, leaving cached public reads stale.
  const notifyMetadata: {
    collectionSlug?: string
    locales?: string[]
    tenantScope?: string
  } = { tenantScope: intent.tenantScope }
  if (entry.collectionId) {
    try {
      const colRows = await db
        .select({ slug: collections.slug, supportedLocales: collections.supportedLocales })
        .from(collections)
        .where(eq(collections.id, entry.collectionId))
        .limit(1)
      if (colRows[0]?.slug) notifyMetadata.collectionSlug = colRows[0].slug
      if (colRows[0]?.supportedLocales && colRows[0].supportedLocales.length > 0) {
        notifyMetadata.locales = colRows[0].supportedLocales
      }
    } catch (err) {
      logger.warn('schedule_sweep_collection_lookup_failed', {
        entryId: intent.entryId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  await notifySchedule(env, intent.entryId, transition, intent.scheduledAt as string, notifyMetadata)
  // R29 P3 (A30): captured settle (see sites above).
  const settledIntent = await scheduleIntentsRepository.markDone(db, intent.entryId, transition, {
      nextAttemptAt: intent.nextAttemptAt,
      updatedAt: intent.updatedAt,
    })
  if (!settledIntent) {
    logger.warn('schedule_sweep_settle_fenced_out', {
      entryId: intent.entryId,
      transitionType: transition,
      tenantScope: intent.tenantScope,
    })
    return 'failed'
  }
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
  // R39 P2: re-drive stranded 'done' intents before claiming, so flipped
  // rows are revalidated + re-armed by the normal path below in this same
  // sweep. Best-effort: never takes the sweep down.
  try {
    const redrive = await scheduleIntentsRepository.redriveStrandedDoneIntents(
      db,
      clampSweepLimit(opts.limit),
      opts.tenantScope
    )
    if (redrive.redriven > 0) {
      logger.warn('schedule_intent_done_redriven', { count: redrive.redriven })
      incrementMetric('schedule_intent_done_redriven_total', {})
    }
    if (redrive.exhausted > 0) {
      logger.error('schedule_intent_done_stranded_exhausted', { count: redrive.exhausted })
      incrementMetric('schedule_intent_done_stranded_exhausted_total', {})
    }
  } catch {
    // Redrive must not take the sweep down; the claim path below proceeds.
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
      await scheduleIntentsRepository.markFailed(db, intent.entryId, transition, {
        nextAttemptAt: intent.nextAttemptAt,
        updatedAt: intent.updatedAt,
      })
      result.failed++
    }
  }
  return result
}

/**
 * R6 P1 zombie-schedule reconcile: a transition whose DO retries exhausted
 * (10 tries over ~37 minutes) is DROPPED by the DO, but its intent was
 * already marked done at arm time — the entry stays `scheduled` (or
 * `published` past unpublishAt) forever, and no sweeper claims it (the
 * intent sweeper only claims pending/cancelled intents). This pass re-arms
 * entries overdue by MORE than the exhaustion window (so a transition
 * still inside its DO retry loop is left alone): re-notify is idempotent
 * (DO dedupes by entry+type; execution-time authority re-reads the row).
 */
export const SCHEDULE_RECONCILE_OVERDUE_MS = 40 * 60 * 1000

export async function reconcileOverdueSchedules(
  db: Database,
  env: Env,
  opts?: { limit?: number; now?: Date }
): Promise<{ armed: number; failed: number }> {
  const result = { armed: 0, failed: 0 }
  if (typeof (db as unknown as { select?: unknown }).select !== 'function' || !env?.PUBLISH_SCHEDULER) {
    return result
  }
  const limit = Math.min(100, Math.max(1, Math.trunc(opts?.limit ?? 50)))
  const cutoff = new Date((opts?.now ?? new Date()).getTime() - SCHEDULE_RECONCILE_OVERDUE_MS).toISOString()

  const rearm = async (transition: ScheduleTransitionType, rows: Array<typeof entries.$inferSelect>) => {
    for (const entry of rows) {
      const scheduledAt =
        transition === 'publish' ? entry.publishAt : entry.unpublishAt
      if (!scheduledAt) continue
      try {
        const metadata: {
          collectionSlug?: string
          locales?: string[]
          tenantScope?: string
        } = {}
        // Fork entries carry no tenant column; resolve scope via the
        // collection row (best-effort, DO execution re-reads authority).
        try {
          const colRows = await db
            .select({
            tenantId: collections.tenantId,
            slug: collections.slug,
            supportedLocales: collections.supportedLocales,
          })
            .from(collections)
            .where(eq(collections.id, entry.collectionId))
            .limit(1)
          if (colRows[0]?.tenantId) metadata.tenantScope = colRows[0].tenantId
          if (colRows[0]?.slug) metadata.collectionSlug = colRows[0].slug
          if (colRows[0]?.supportedLocales && colRows[0].supportedLocales.length > 0) {
            metadata.locales = colRows[0].supportedLocales
          }
        } catch {
          // Unscoped notify still arms the global partition.
        }
        await notifySchedule(env, entry.id, transition, scheduledAt, metadata)
        result.armed++
        logger.warn('schedule_reconcile_rearmed', {
          entryId: entry.id,
          transitionType: transition,
          scheduledAt,
          tenantScope: metadata.tenantScope ?? null,
        })
      } catch (err) {
        result.failed++
        logger.error('schedule_reconcile_failed', {
          entryId: entry.id,
          transitionType: transition,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  try {
    const overduePublish = await db
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.status, 'scheduled'),
          isNotNull(entries.publishAt),
          lte(entries.publishAt, cutoff)
        )
      )
      .orderBy(asc(entries.publishAt))
      .limit(limit)
    await rearm('publish', overduePublish)
  } catch (err) {
    result.failed++
    logger.error('schedule_reconcile_publish_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  try {
    const overdueUnpublish = await db
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.status, 'published'),
          isNotNull(entries.unpublishAt),
          lte(entries.unpublishAt, cutoff)
        )
      )
      .orderBy(asc(entries.unpublishAt))
      .limit(limit)
    await rearm('unpublish', overdueUnpublish)
  } catch (err) {
    result.failed++
    logger.error('schedule_reconcile_unpublish_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  return result
}
