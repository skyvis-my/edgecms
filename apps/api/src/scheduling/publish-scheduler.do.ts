/**
 * Publish Scheduler Durable Object
 *
 * Implements alarm-based exact-time publish/unpublish transitions.
 * Maintains a sorted queue of pending transitions and uses Durable Object alarms
 * to fire at precise timestamps rather than polling with cron.
 */

import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { executeCommand } from '@/commands/engine'
import { entries } from '@/database/schema/entries.schema'
import type { Env } from '@/env'
import { kvService } from '@/cache/kv.service'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

/**
 * A single pending transition in the queue.
 */
export type PendingTransition = {
  entryId: string
  transitionType: 'publish' | 'unpublish'
  scheduledAt: string // ISO 8601 timestamp
  collectionSlug?: string
  locales?: string[]
  tenantScope?: string
  /** Failed execution attempts so far (absent until the first failure). */
  retryCount?: number
  /** Earliest time a failed transition may be retried (backoff gate). */
  nextRetryAt?: string
  /**
   * Epoch millis of scheduledAt, stamped at enqueue/sort time so alarm
   * paths never re-parse dates per comparison. Additive stored field;
   * absent on legacy rows (computed + stamped on first use).
   */
  dueMs?: number
  /**
   * The scheduledAt string `dueMs` was derived from. The stamp is trusted
   * only when this still equals the row's scheduledAt — a rewritten
   * scheduledAt (restore/re-arm paths) invalidates the stamp instead of
   * silently keeping the row due at the old time. String compare is free;
   * no date parse is needed to validate.
   */
  dueMsFor?: string
  /**
   * JSON byte length measured when first packed, reused by later
   * saveQueue calls instead of re-serializing per save. Approximate after
   * retry mutations (drift is tens of bytes; the 64KB shard budget sits
   * far under the 128KB platform cap). Absent on legacy rows.
   */
  serializedBytes?: number
}

/**
 * Storage key for the pending transitions queue in DO storage.
 *
 * Queues that fit a single value keep this historical shape. A queue whose
 * serialized form would approach the platform's hard 128KB per-value cap is
 * split across QUEUE_SHARD_PREFIX records with a QUEUE_META_KEY pointer, so
 * bulk scheduling persists instead of throwing. The two layouts are mutually
 * exclusive per write — readers must consult the meta first.
 */
const QUEUE_STORAGE_KEY = 'pending_transitions'
const QUEUE_META_KEY = 'pending_transitions_meta'
const QUEUE_SHARD_PREFIX = 'pending_transitions_shard_'

/** DO storage caps one value at 128KB; shard well inside that. */
const QUEUE_SHARD_BYTE_BUDGET = 64 * 1024
const QUEUE_SHARD_ENTRY_LIMIT = 200

/**
 * Q1 (R6): durable record of the batch the current alarm() invocation has
 * claimed but not yet accounted for. alarm() removes up to
 * MAX_TRANSITIONS_PER_ALARM transitions from the queue BEFORE executing them;
 * if the invocation is aborted mid-batch (DO CPU/wall limit — this has
 * happened in production, see the batch-cap comment below) an in-memory
 * re-queue never reaches storage and the claimed rows would exist in neither
 * the queue nor any retry record. Persisting the claim under its own key makes
 * the batch recoverable: the next alarm() merges any stale record back into
 * the queue before claiming (at-least-once re-arm). The clean path deletes it.
 */
const QUEUE_INFLIGHT_KEY = 'pending_transitions_inflight'
type InflightBatch = { claimedAt: string; transitions: PendingTransition[] }

/**
 * Hard ceiling on how far ahead a DO alarm may be armed.
 *
 * Cloudflare rejects `storage.setAlarm()` for a time more than ~one year in the
 * future, and until this constant existed `scheduleNextAlarm` passed
 * `Math.min(due)` straight through, so a single "publish this in 2100"
 * transition made the ARM THROW (nothing on the schedule path bounds the date:
 * `isValidScheduleAt` only checks that the string parses and
 * `schedulePublishPayload` declares `publishAt: timestamp` =
 * `String({ minLength: 1 })`, i.e. no format and no cap). The throw was not a
 * delay, it was state corruption:
 * - `addPendingTransition` persists the queue BEFORE arming, so a rejected arm
 *   left a stored transition with no alarm at all.
 * - inside `alarm()` the arm sits between the inflight write and the recovery
 *   arm, so a rejected arm stranded the claimed batch in QUEUE_INFLIGHT_KEY
 *   with no alarm, and the inflight merge only runs from `alarm()`.
 *
 * 364 days keeps a full day of margin under the platform limit, and rows are
 * NEVER dropped for being beyond it: the desired due time is clamped to
 * `now + MAX_ALARM_HORIZON_MS` and the resulting "hop" alarm re-enters
 * `alarm()`, finds the row not-yet-due, and re-arms, so the row converges to an
 * exact-time alarm the moment it comes inside the horizon.
 *
 * Why not reject at `/add` instead: `notifySchedule` consumes the response body
 * WITHOUT checking the status and both the command handler and the sweeper then
 * `markDone` the intent, so a 4xx there converts a delayed publish into a
 * silently lost one. The rejection therefore lives nowhere in the DO; a
 * user-facing "too far ahead" error would have to be added at the command
 * boundary together with a status check in `notifySchedule` (follow-up).
 */
export const MAX_ALARM_HORIZON_MS = 364 * 24 * 60 * 60 * 1000

/** Clamp a desired alarm time to what the platform will actually accept. */
function clampAlarmTimeToHorizon(dueMs: number, nowMs: number): number {
  return Math.min(dueMs, nowMs + MAX_ALARM_HORIZON_MS)
}

/**
 * Upper bound on how long an inflight batch may wait for its recovery alarm.
 * While claimed transitions are in flight, an alarm is guaranteed to re-fire
 * within this window (unless an earlier one is already armed), so recovery of
 * an aborted batch never depends on a future /add happening.
 */
const INFLIGHT_RECOVERY_ALARM_DELAY_MS = 60_000

/**
 * Transitions executed per alarm invocation. Mass-due partitions used to run
 * until Cloudflare aborted the invocation mid-batch, losing queue position.
 */
export const MAX_TRANSITIONS_PER_ALARM = 25

/**
 * Wall-clock budget for the executeTransition loop of a single alarm()
 * invocation (finding L9a-M5).
 *
 * alarm() wraps its whole body in blockConcurrencyWhile, and that is load
 * bearing: it is what makes a concurrent /add or /remove unable to clobber the
 * queue snapshot the claim is built from (pinned by
 * publish-scheduler.retry.test.ts 'serializes alarm against concurrent /add').
 * The cost is that the gate stays shut for the entire batch, and each
 * transition is a chain of SEQUENTIAL out-of-DO awaits — measured at 39 for a
 * full claim (25 executeCommand calls, which never overlap, plus 14 DO storage
 * round trips), and each executeCommand itself is several awaited D1/KV round
 * trips. A tenant mass-scheduling publishes therefore made the DO unresponsive
 * to the admin's own schedule/cancel calls for the whole batch, and the 60s
 * inflight-recovery alarm re-enters the same block.
 *
 * The bound is deliberately on WALL CLOCK, not on the transition count:
 * MAX_TRANSITIONS_PER_ALARM stays 25 so the claim/drain semantics pinned by
 * src/tests/scheduling/publish-scheduler.batching.test.ts are untouched, and a
 * fast batch (the normal case) still runs all 25 in one invocation. Only a
 * genuinely slow batch is cut short, and it stops after ~1s instead of ~7.5s.
 *
 * Forward progress is guaranteed: the budget is only consulted from the SECOND
 * transition onward, so no invocation can defer everything it claimed and
 * re-arm itself into a no-op loop.
 */
export const ALARM_EXECUTION_BUDGET_MS = 1000

/** Bounded retry policy for failed transitions (transient errors must not lose publishes). */
const TRANSITION_MAX_RETRIES = 10
const TRANSITION_BASE_BACKOFF_MS = 30_000
const TRANSITION_MAX_BACKOFF_MS = 5 * 60_000

type QueueShardMeta = { shards: number }

const textEncoder = new TextEncoder()

function byteLength(value: unknown): number {
  const json = JSON.stringify(value)
  return json === undefined ? 0 : textEncoder.encode(json).length
}

function shardKey(index: number): string {
  return `${QUEUE_SHARD_PREFIX}${String(index).padStart(4, '0')}`
}

function shardCountOf(value: unknown): number {
  const shards = (value as QueueShardMeta | undefined)?.shards
  return typeof shards === 'number' && Number.isFinite(shards) ? Math.max(0, Math.trunc(shards)) : 0
}

/** Packs a queue into values that each stay under the DO per-value size cap. */
function packQueueShards(queue: PendingTransition[]): PendingTransition[][] {
  const shards: PendingTransition[][] = []
  let current: PendingTransition[] = []
  let currentBytes = 2 // "[]"

  for (const transition of queue) {
    // Reuse the byte length measured at first pack instead of
    // re-serializing every transition on every save.
    if (typeof transition.serializedBytes !== 'number' || transition.serializedBytes <= 0) {
      transition.serializedBytes = byteLength(transition)
    }
    const entryBytes = transition.serializedBytes + 1 // + JSON array separator
    if (entryBytes > QUEUE_SHARD_BYTE_BUDGET) {
      // Indivisible: the write will be rejected by the platform. Surface it
      // rather than silently dropping the scheduled transition.
      logger.error('scheduler_transition_exceeds_shard_budget', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        bytes: entryBytes,
      })
    }
    if (
      current.length > 0 &&
      (current.length >= QUEUE_SHARD_ENTRY_LIMIT ||
        currentBytes + entryBytes > QUEUE_SHARD_BYTE_BUDGET)
    ) {
      shards.push(current)
      current = []
      currentBytes = 2
    }
    current.push(transition)
    currentBytes += entryBytes
  }

  if (current.length > 0) shards.push(current)
  return shards
}

function transitionBackoffMs(retryCount: number): number {
  return Math.min(TRANSITION_MAX_BACKOFF_MS, TRANSITION_BASE_BACKOFF_MS * 2 ** (retryCount - 1))
}

/**
 * Parse a scheduledAt value to epoch millis, or null when invalid.
 * Rejects non-strings, unparseable dates (NaN), and out-of-range overflow
 * (e.g. year > 275760) BEFORE they can poison the alarm computation: a NaN
 * due time would otherwise silence the whole partition's alarm chain.
 */
export function parseScheduledAtMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** Effective due time: a failed transition is gated by its retry backoff. */
function stampedDueMs(transition: PendingTransition): number | null {
  return typeof transition.dueMs === 'number' &&
    Number.isFinite(transition.dueMs) &&
    transition.dueMsFor === transition.scheduledAt
    ? transition.dueMs
    : null
}

function effectiveDueTime(transition: PendingTransition): number {
  // The dueMs stamp is trusted only while its source string still matches
  // scheduledAt (see dueMsFor); otherwise parse once and restamp. nextRetryAt
  // is REWRITTEN at requeue time, so no stamp is kept for it — retry-gated
  // rows (a minority) parse it directly.
  const scheduled = stampedDueMs(transition) ?? parseScheduledAtMs(transition.scheduledAt)
  if (scheduled === null) return Number.NaN
  if (!transition.nextRetryAt) return scheduled
  const retry = parseScheduledAtMs(transition.nextRetryAt)
  return retry === null ? scheduled : Math.max(scheduled, retry)
}

/**
 * Execution-time schedule authority (R7 defects 1 + 2, one root cause).
 *
 * Defect 1: alarm() claims (persists out of the queue) its whole batch BEFORE
 * executing it, all inside one blockConcurrencyWhile hold. A cancel landing
 * mid-batch queues its /remove behind the gate, finds the claimed row in
 * neither the queue nor the inflight record, reports nothing-to-remove, and
 * the in-flight executeTransition would run anyway — `draft -> published` is
 * a VALID lifecycle transition, so the cancelled entry went live AFTER the
 * cancel returned success.
 *
 * Defect 2: a detached /add (waitUntil) can arm the DO AFTER a successful
 * cancel already marked its intent done. The sweeper only revisits
 * pending/cancelled rows, so that phantom arm had no reconciliation path and
 * published days later.
 *
 * Both windows collapse to the same invariant: the SCHEDULE ROW in D1 is the
 * only authority to execute a transition. Before executeCommand, re-read the
 * entry and ABORT when the row no longer authorizes it — publish requires
 * status 'scheduled' AND publishAt at the same instant as the transition's
 * scheduledAt; unpublish requires status 'published' AND unpublishAt at the
 * same instant. A cancel/reschedule that committed at ANY point before the
 * command (queue-removable or not) therefore cannot be published over.
 *
 * The abort is TERMINAL by design: it is a deliberate no-op, not a failure.
 * It must not consume the retry budget and must not requeue — a stale row
 * re-queued would livelock the alarm. The engine-side idempotency ledger is
 * NOT consulted: an aborted transition never had a terminal outcome to replay.
 *
 * Timestamp comparison is EPOCH-MILLIS, not raw string equality: both sides
 * are ISO strings but written by different layers (the command handlers store
 * the payload string verbatim; the sweeper/DO round-trip through
 * new Date(...).toISOString()). A format-sensitive comparison would silently
 * abort every publish — strictly worse than the bug this closes.
 *
 * Fail-closed contract (W5-08, supersedes the blanket fail-open rule): a
 * capable DB binding whose authority query THROWS yields 'unknown', and
 * executeTransition throws on 'unknown' so the alarm requeues with bounded
 * backoff instead of firing blind — a transient D1 outage recovers on retry
 * rather than publishing over a concurrent cancel. Two pass-throughs remain
 * (both pre-existing end-states): a structurally incapable binding (no
 * prepare — the engine fails on the same binding, so no blind success is
 * possible) and a missing entry row (engine ENTRY_NOT_FOUND retries to
 * exhaustion; the sweeper owns intent teardown).
 */
type ScheduleAuthority = {
  decision: 'authorized' | 'aborted' | 'unknown'
  entryStatus: string | null
  entryTimestamp: string | null
}

function entryAuthorizesTransition(
  row: { status: string; publishAt: string | null; unpublishAt: string | null },
  transition: PendingTransition
): boolean {
  const expectedMs = parseScheduledAtMs(transition.scheduledAt)
  if (expectedMs === null) return false
  const requiredStatus = transition.transitionType === 'publish' ? 'scheduled' : 'published'
  const liveTimestamp =
    transition.transitionType === 'publish' ? row.publishAt : row.unpublishAt
  const liveMs = parseScheduledAtMs(liveTimestamp)
  return row.status === requiredStatus && liveMs !== null && liveMs === expectedMs
}

/**
 * PublishScheduler Durable Object
 *
 * Manages a sorted queue of pending publish/unpublish transitions.
 * Uses DO alarms to process transitions at their exact scheduled time.
 */
export class PublishScheduler {
  /**
   * Ticket 42: deferred work registered through the shim executionCtx
   * during `executeTransition` (RAG indexing/teardown scheduled by the
   * publish/unpublish handlers). DurableObjectState exposes no `waitUntil`,
   * so without this drain the work detached onto a bare promise the
   * runtime may kill when the alarm invocation returns.
   */
  private pendingDeferredWork: Promise<unknown>[] = []

  constructor(
    private state: DurableObjectState,
    private env: Env
  ) {}

  private async drainDeferredWork(): Promise<void> {
    const pending = this.pendingDeferredWork.splice(0)
    if (pending.length === 0) return
    await Promise.allSettled(pending)
  }

  /**
   * Get the current pending transitions queue from storage, reassembling
   * sharded state and falling back to the legacy single-value shape.
   */
  private async getQueue(): Promise<PendingTransition[]> {
    const shardCount = shardCountOf(await this.state.storage.get<QueueShardMeta>(QUEUE_META_KEY))

    if (shardCount === 0) {
      const queue = await this.state.storage.get<PendingTransition[]>(QUEUE_STORAGE_KEY)
      return Array.isArray(queue) ? queue : []
    }

    const keys: string[] = []
    for (let index = 0; index < shardCount; index++) keys.push(shardKey(index))
    const shards = await Promise.all(
      keys.map((key) => this.state.storage.get<PendingTransition[]>(key))
    )

    const queue: PendingTransition[] = []
    for (const shard of shards) {
      if (Array.isArray(shard)) queue.push(...shard)
    }
    return queue
  }

  /**
   * Save the pending transitions queue, sharding it once a single value would
   * approach the DO size cap, and clearing records of the layout no longer in
   * use so stale transitions are never read back.
   */
  private async saveQueue(queue: PendingTransition[]): Promise<void> {
    const previousShards = shardCountOf(
      await this.state.storage.get<QueueShardMeta>(QUEUE_META_KEY)
    )
    const shards = packQueueShards(queue)
    const chunked = shards.length > 1

    if (chunked) {
      await Promise.all(
        shards.map((shard, index) => this.state.storage.put(shardKey(index), shard))
      )
      await this.state.storage.put(QUEUE_META_KEY, { shards: shards.length })
      await this.state.storage.delete(QUEUE_STORAGE_KEY)
    } else {
      await this.state.storage.put(QUEUE_STORAGE_KEY, queue)
      await this.state.storage.delete(QUEUE_META_KEY)
    }

    const retainedShards = chunked ? shards.length : 0
    const surplusDeletes: Promise<unknown>[] = []
    for (let index = retainedShards; index < previousShards; index++) {
      surplusDeletes.push(this.state.storage.delete(shardKey(index)))
    }
    if (surplusDeletes.length > 0) await Promise.all(surplusDeletes)
  }

  /**
   * Sort the queue by scheduledAt timestamp (earliest first).
   */
  private sortQueue(queue: PendingTransition[]): PendingTransition[] {
    // Decorate-sort-undecorate: parse each scheduledAt once (or reuse the
    // stamped dueMs) instead of two Date parses per comparison. Unparsable
    // rows sort last (they are dropped by the alarm paths, never armed).
    const decorated = queue.map((transition) => {
      let dueMs = stampedDueMs(transition)
      if (dueMs === null) {
        dueMs = parseScheduledAtMs(transition.scheduledAt)
        if (dueMs !== null) {
          transition.dueMs = dueMs
          transition.dueMsFor = transition.scheduledAt
        }
      }
      return { transition, dueMs: dueMs ?? Number.POSITIVE_INFINITY }
    })
    decorated.sort((a, b) => a.dueMs - b.dueMs)
    return decorated.map((entry) => entry.transition)
  }

  /**
   * Schedule the next alarm for the earliest pending transition.
   * If the queue is empty, deletes any existing alarm.
   *
   * Returns the armed alarm time, or null when the alarm was deleted. alarm()
   * uses the return value to decide whether an inflight-batch recovery alarm
   * must be armed on top (Q1).
   */
  private async scheduleNextAlarm(queue: PendingTransition[]): Promise<number | null> {
    if (queue.length === 0) {
      // No pending transitions, delete alarm
      await this.state.storage.deleteAlarm()
      return null
    }

    // Alarm at the earliest effective due time (retry backoff included).
    // Invalid (NaN) due times are skipped with an explicit log — one poisoned
    // transition must never silence the alarm for the whole partition.
    let earliest = Number.POSITIVE_INFINITY
    let earliestTransition: PendingTransition | undefined
    const invalidRows: PendingTransition[] = []
    for (const transition of queue) {
      const due = effectiveDueTime(transition)
      if (!Number.isFinite(due)) {
        invalidRows.push(transition)
        logger.error('scheduler_alarm_invalid_transition', {
          entryId: transition.entryId,
          transitionType: transition.transitionType,
          scheduledAt: transition.scheduledAt,
          nextRetryAt: transition.nextRetryAt,
          // Q3: strand events must be attributable to a tenant.
          tenantScope: transition.tenantScope,
          collectionSlug: transition.collectionSlug,
        })
        continue
      }
      if (due < earliest) {
        earliest = due
        earliestTransition = transition
      }
    }
    if (!Number.isFinite(earliest)) {
      logger.error('scheduler_alarm_no_valid_transitions', {
        queueSize: queue.length,
        droppedCount: invalidRows.length,
        tenantScopes: Array.from(new Set(invalidRows.map((t) => t.tenantScope ?? 'global'))),
      })
      // Q2: a queue whose rows ALL have an unparseable due time can never
      // produce an alarm, and deleting the alarm here would be terminal — the
      // rows would sit in storage forever (neither executed, dropped, nor
      // drained) until an unrelated /add re-armed. These rows are provably
      // unexecutable, not merely not-yet-due (effectiveDueTime is finite
      // whenever scheduledAt parses; anything still valid was armed above), so
      // mirror alarm()'s drop-with-log and persist the pruned queue: the
      // stored layout converges to empty-or-armed.
      if (invalidRows.length > 0) {
        const invalidSet = new Set(invalidRows)
        await this.saveQueue(queue.filter((t) => !invalidSet.has(t)))
      }
      await this.state.storage.deleteAlarm()
      return null
    }

    // Arm for the scheduled time, clamped to the horizon the platform accepts
    // (see MAX_ALARM_HORIZON_MS). A beyond-horizon row is kept in the queue and
    // reached by a hop alarm, so this call can no longer throw the row away.
    const armedAt = clampAlarmTimeToHorizon(earliest, Date.now())
    if (armedAt !== earliest) {
      logger.warn('scheduler_alarm_horizon_clamped', {
        entryId: earliestTransition?.entryId,
        transitionType: earliestTransition?.transitionType,
        scheduledAt: earliestTransition?.scheduledAt,
        tenantScope: earliestTransition?.tenantScope,
        desiredDue: earliest,
        armedAt,
        hopDelayMs: MAX_ALARM_HORIZON_MS,
        queueSize: queue.length,
      })
    }
    await this.state.storage.setAlarm(armedAt)
    return armedAt
  }

  /**
   * Best-effort "wake me shortly" arm used when the real arm could not be
   * computed or persisted. It is deliberately NOT inside blockConcurrencyWhile
   * (callers already hold that gate) and never throws: if even this arm fails,
   * the caller's original error is what surfaces.
   */
  private async armHopAlarm(reason: string): Promise<void> {
    try {
      await this.state.storage.setAlarm(Date.now() + INFLIGHT_RECOVERY_ALARM_DELAY_MS)
    } catch (err) {
      logger.error('scheduler_hop_arm_failed', {
        reason,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * Add a pending transition to the queue.
   * Re-schedules the alarm if this transition is the new earliest.
   *
   * @param entryId - The entry ID to transition
   * @param transitionType - 'publish' or 'unpublish'
   * @param scheduledAt - ISO 8601 timestamp when transition should occur
   */
  async addPendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish',
    scheduledAt: string,
    metadata?: { collectionSlug?: string; locales?: string[]; tenantScope?: string }
  ): Promise<void> {
    // Validate BEFORE touching storage: a NaN scheduledAt would poison the
    // sorted queue and silence the partition's alarm chain.
    const dueMs = parseScheduledAtMs(scheduledAt)
    if (dueMs === null) {
      logger.error('scheduler_add_invalid_scheduled_at', {
        entryId,
        transitionType,
        scheduledAt,
      })
      return
    }
    // Serialize the read-modify-write against concurrent alarm()/remove()
    // so an in-flight alarm cannot clobber this addition (and vice versa).
    await this.state.blockConcurrencyWhile(async () => {
      const queue = await this.getQueue()

      // Remove any existing transition for this entry+type (replace behavior)
      const filteredQueue = queue.filter(
        (t) => !(t.entryId === entryId && t.transitionType === transitionType)
      )

      // Add the new transition
      filteredQueue.push({
        entryId,
        transitionType,
        scheduledAt,
        collectionSlug: metadata?.collectionSlug,
        locales: metadata?.locales,
        tenantScope: metadata?.tenantScope,
        dueMs,
        dueMsFor: scheduledAt,
      })

      // Sort by scheduled time
      const sortedQueue = this.sortQueue(filteredQueue)

      // Save the updated queue
      await this.saveQueue(sortedQueue)

      // Re-schedule alarm for the earliest pending transition. The row is
      // already durable at this point, so an arm that throws (platform/storage
      // rejection — the horizon case is now clamped, so this is a genuine
      // storage failure) must not leave the tenant with a stored transition and
      // no alarm: fall back to a near-term hop and still surface the error.
      try {
        await this.scheduleNextAlarm(sortedQueue)
      } catch (err) {
        logger.error('scheduler_add_arm_failed', {
          entryId,
          transitionType,
          scheduledAt,
          tenantScope: metadata?.tenantScope,
          error: err instanceof Error ? err.message : String(err),
        })
        await this.armHopAlarm('add_arm_failed')
        throw err
      }
    })
  }

  /**
   * Remove a pending transition from the queue.
   * Used when a scheduled transition is cancelled.
   *
   * The full queue is read and rewritten, so an entry held in a shard other than
   * the first record is actually cancelled rather than left to publish.
   *
   * @param entryId - The entry ID
   * @param transitionType - 'publish' or 'unpublish'
   */
  async removePendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish'
  ): Promise<void> {
    await this.state.blockConcurrencyWhile(async () => {
      const queue = await this.getQueue()

      // Filter out the matching transition
      const filteredQueue = queue.filter(
        (t) => !(t.entryId === entryId && t.transitionType === transitionType)
      )

      // Save the updated queue
      if (filteredQueue.length !== queue.length) await this.saveQueue(filteredQueue)

      // Q1: a cancelled transition must also leave any stale inflight record,
      // otherwise the inflight merge would resurrect it and publish content
      // the user just cancelled.
      await this.removeTransitionFromInflight(entryId, transitionType)

      // Re-schedule alarm for the new earliest pending transition
      await this.scheduleNextAlarm(filteredQueue)
    })
  }

  /**
   * Drop one transition from the inflight claim record (Q1). A no-op when no
   * record exists or it does not hold the transition.
   */
  private async removeTransitionFromInflight(
    entryId: string,
    transitionType: 'publish' | 'unpublish'
  ): Promise<void> {
    const inflight = await this.state.storage.get<InflightBatch>(QUEUE_INFLIGHT_KEY)
    if (!inflight || !Array.isArray(inflight.transitions) || inflight.transitions.length === 0) {
      return
    }
    const remaining = inflight.transitions.filter(
      (t) => !(t.entryId === entryId && t.transitionType === transitionType)
    )
    if (remaining.length === inflight.transitions.length) return
    if (remaining.length === 0) {
      await this.state.storage.delete(QUEUE_INFLIGHT_KEY)
    } else {
      await this.state.storage.put(QUEUE_INFLIGHT_KEY, { ...inflight, transitions: remaining })
    }
  }

  /**
   * Alarm handler - fires when a scheduled transition is due.
   *
   * Processes at most MAX_TRANSITIONS_PER_ALARM due transitions per invocation,
   * persisting the claimed batch out of the queue (and into an inflight record)
   * BEFORE executing it, then chains the alarm for whatever is still pending.
   * Execution additionally stops once ALARM_EXECUTION_BUDGET_MS has been spent
   * (L9a-M5); the un-attempted remainder returns to the queue untouched and the
   * final scheduleNextAlarm() re-arms for it immediately, so the bound shortens
   * how long the gate is shut without lowering how much a batch can claim.
   *
   * Q1 durability contract: every claimed transition is accounted for in
   * storage at all times. The inflight record survives an abort between the
   * claim and the final save; the next alarm() merges it back before claiming
   * (at-least-once), and the clean path deletes it. Re-merged rows keep their
   * attempt identity (entryId + scheduledAt + type + retryCount), which is
   * exactly the input to executeTransition's idempotency key: a transition
   * whose command already reached a terminal ledger outcome replays as the
   * cached result instead of re-mutating, and handlePublishNow/
   * handleUnpublishNow reject an entry already in the target status.
   * The budget defers rows back into the queue while they are STILL inside the
   * inflight record, so that contract is unchanged (never in neither, and the
   * merge dedup tolerates being in both).
   */
  async alarm(): Promise<void> {
    // Serialize against concurrent /add and /remove: the queue snapshot
    // taken here must not be clobbered by a parallel read-modify-write.
    // This is deliberately NOT relaxed for latency — see the ALARM_EXECUTION
    // BUDGET_MS constant, which bounds the hold from the inside instead.
    await this.state.blockConcurrencyWhile(async () => {
      const now = new Date()
      let queue = await this.getQueue()

      // Q1: recover the claimed batch of a prior aborted invocation BEFORE
      // claiming anything. At-least-once re-arm: rows still in the queue
      // (e.g. superseded by a newer /add) keep the queue copy; a cancellation
      // that already ran removePendingTransition has purged the row from the
      // inflight record, so cancelled transitions are never resurrected here.
      const inflight = await this.state.storage.get<InflightBatch>(QUEUE_INFLIGHT_KEY)
      if (inflight && Array.isArray(inflight.transitions) && inflight.transitions.length > 0) {
        const stale = inflight.transitions.filter(
          (t) => t && typeof t.entryId === 'string' && typeof t.transitionType === 'string'
        )
        logger.warn('scheduler_inflight_batch_recovered', {
          claimedAt: inflight.claimedAt ?? null,
          count: stale.length,
          transitions: stale.map((t) => ({
            entryId: t.entryId,
            transitionType: t.transitionType,
            tenantScope: t.tenantScope ?? null,
            retryCount: t.retryCount ?? 0,
          })),
        })
        const queueKeys = new Set(queue.map((t) => `${t.entryId}:${t.transitionType}`))
        const restored = stale.filter((t) => !queueKeys.has(`${t.entryId}:${t.transitionType}`))
        if (restored.length > 0) {
          queue = this.sortQueue([...queue, ...restored])
          await this.saveQueue(queue)
        }
      }
      if (inflight !== undefined) {
        // Deleted only after the merge save: an abort between the two leaves
        // the rows in BOTH records, which the dedup above tolerates.
        await this.state.storage.delete(QUEUE_INFLIGHT_KEY)
      }

      // Find all due transitions (effective due time <= now, honoring
      // retry backoff gates on previously failed transitions).
      const dueTransitions: PendingTransition[] = []
      const remainingTransitions: PendingTransition[] = []

      for (const transition of queue) {
        const dueTime = effectiveDueTime(transition)
        if (!Number.isFinite(dueTime)) {
          // Poisoned row (invalid scheduledAt/nextRetryAt): drop with an
          // explicit log instead of silently wedging the queue forever.
          logger.error('scheduler_transition_invalid_dropped', {
            entryId: transition.entryId,
            transitionType: transition.transitionType,
            scheduledAt: transition.scheduledAt,
            nextRetryAt: transition.nextRetryAt,
            // Q3: a dropped publish must be attributable to a tenant.
            tenantScope: transition.tenantScope,
            collectionSlug: transition.collectionSlug,
          })
          continue
        }
        if (dueTime <= now.getTime()) {
          dueTransitions.push(transition)
        } else {
          remainingTransitions.push(transition)
        }
      }

      // Claim before execute: take at most MAX_TRANSITIONS_PER_ALARM due
      // transitions and persist the queue WITHOUT them before anything runs. If
      // Cloudflare aborts this invocation at the DO CPU/wall limit, the position
      // of the rest of the queue is already durable and the re-armed alarm below
      // keeps the backlog draining, instead of the same alarm re-firing forever.
      const claimed = dueTransitions.slice(0, MAX_TRANSITIONS_PER_ALARM)
      const deferred = dueTransitions.slice(MAX_TRANSITIONS_PER_ALARM)
      const claimedQueue = this.sortQueue([...remainingTransitions, ...deferred])

      // Q1/R8: everything from the inflight claim to the final re-arm can throw
      // (a sharded saveQueue rejection, a storage-level setAlarm failure — the
      // alarm horizon case is now clamped, but the platform can still refuse an
      // arm). The alarm that woke this invocation is already consumed, so a throw
      // anywhere in here would leave the claimed batch in QUEUE_INFLIGHT_KEY with
      // NO armed alarm, and the inflight merge that rescues it only runs inside
      // alarm(): permanent silent loss. The finally keeps the recovery promise
      // unconditional — and it stays a no-op on the clean path, so a healthy run
      // keeps its exact next-due arm.
      let claimSettled = false
      let inflightRecordCleared = false
      try {
        // Q1: write the inflight record BEFORE removing the batch from the
        // queue. An abort between the two writes leaves the rows in both
        // records (harmless: the merge dedups); the reverse order could leave
        // them in neither, which is the loss this fix exists to close.
        if (claimed.length > 0) {
          const inflightBatch: InflightBatch = {
            claimedAt: now.toISOString(),
            transitions: claimed,
          }
          await this.state.storage.put(QUEUE_INFLIGHT_KEY, inflightBatch)
        }
        await this.saveQueue(claimedQueue)
        const armedAt = await this.scheduleNextAlarm(claimedQueue)
        if (claimed.length > 0) {
          // Guarantee a re-fire while an inflight batch exists: with the queue
          // empty (armedAt === null) the claim above deleted the alarm, so an
          // abort here strands the batch unless recovery is armed; with a far
          // future row next, the stale batch would wait on it. The final
          // scheduleNextAlarm() below retargets/cancels this on clean completion.
          const recoveryDue = now.getTime() + INFLIGHT_RECOVERY_ALARM_DELAY_MS
          if (armedAt === null || armedAt > recoveryDue) {
            await this.state.storage.setAlarm(recoveryDue)
          }
        }

        if (deferred.length > 0) {
          logger.info('scheduler_alarm_batch_bound', {
            handled: claimed.length,
            deferred: deferred.length,
            bound: MAX_TRANSITIONS_PER_ALARM,
          })
        }

        // Process each claimed transition. Failed transitions are RE-QUEUED with
        // exponential backoff — a transient error must never permanently lose
        // a scheduled publish.
        const requeuedTransitions: PendingTransition[] = []
        // Claimed rows the wall-clock budget cut off before they were attempted
        // (L9a-M5). They go back to the queue VERBATIM — no retryCount bump, no
        // nextRetryAt — so their attempt identity, and therefore the engine
        // idempotency key, is exactly what it was before the break.
        const budgetDeferredTransitions: PendingTransition[] = []
        const batchStartedAt = Date.now()
        for (let index = 0; index < claimed.length; index++) {
          const transition = claimed[index] as PendingTransition
          // index > 0 keeps the guarantee that a budgeted invocation still makes
          // progress: if the budget could trip on the first row, the alarm would
          // re-arm for the same past-due rows and spin without executing anything.
          if (index > 0 && Date.now() - batchStartedAt >= ALARM_EXECUTION_BUDGET_MS) {
            budgetDeferredTransitions.push(...claimed.slice(index))
            logger.info('scheduler_alarm_execution_budget', {
              executed: index,
              deferredByBudget: claimed.length - index,
              budgetMs: ALARM_EXECUTION_BUDGET_MS,
              elapsedMs: Date.now() - batchStartedAt,
            })
            break
          }
          try {
            await this.executeTransition(transition)
          } catch (err) {
            const retryCount = (transition.retryCount ?? 0) + 1
            logger.error('scheduler_transition_failed', {
              transitionType: transition.transitionType,
              entryId: transition.entryId,
              error: err instanceof Error ? err.message : String(err),
              retryCount,
            })
            if (retryCount >= TRANSITION_MAX_RETRIES) {
              // Bounded retries exhausted (persistent failure): drop with an
              // explicit error log rather than looping the alarm forever.
              logger.error('scheduler_transition_exhausted', {
                transitionType: transition.transitionType,
                entryId: transition.entryId,
                scheduledAt: transition.scheduledAt,
                retryCount,
                // Q3: an exhausted publish must be attributable to a tenant.
                tenantScope: transition.tenantScope,
                collectionSlug: transition.collectionSlug,
              })
              continue
            }
            const delayMs = transitionBackoffMs(retryCount)
            requeuedTransitions.push({
              ...transition,
              retryCount,
              nextRetryAt: new Date(now.getTime() + delayMs).toISOString(),
            })
          }
          // Ticket 42: await deferred work (RAG index/teardown) registered
          // during this transition before the alarm invocation can return
          // and the runtime drops the isolate. allSettled — a deferred
          // failure must not fail or requeue the committed transition.
          await this.drainDeferredWork()
        }

        // Save the still-pending queue plus re-queued failed transitions plus
        // anything the budget stopped short of. Every claimed transition is now
        // accounted for: executed, terminal-aborted (the schedule row no longer
        // authorizes it — see the ScheduleAuthority contract), re-queued with
        // backoff, returned to the queue by the budget, or dropped above with an
        // explicit log.
        const nextQueue = this.sortQueue([
          ...claimedQueue,
          ...requeuedTransitions,
          ...budgetDeferredTransitions,
        ])
        await this.saveQueue(nextQueue)

        // Q1: delete the inflight record BEFORE the final re-arm. If an abort
        // lands between the two, the alarm still points at the claim-time
        // recovery slot; the next invocation finds an empty-or-re-armed state.
        if (claimed.length > 0) {
          await this.state.storage.delete(QUEUE_INFLIGHT_KEY)
          inflightRecordCleared = true
        }

        // Chain alarm for the next pending transition (or the retry backoff).
        await this.scheduleNextAlarm(nextQueue)
        claimSettled = true
      } finally {
        if (claimed.length > 0 && !claimSettled) {
          logger.error('scheduler_alarm_arm_recovery_after_failure', {
            claimed: claimed.length,
            // Rows the abort left unaccounted for: still in the inflight record
            // until the clean-path delete runs.
            inflightTransitions: inflightRecordCleared ? 0 : claimed.length,
            entryIds: claimed.map((t) => t.entryId).slice(0, 5),
            tenantScope: claimed[0]?.tenantScope,
            recoveryDelayMs: INFLIGHT_RECOVERY_ALARM_DELAY_MS,
          })
          // Best-effort: guarantees a re-fire so the next alarm() merges the
          // claim back and retries it. Never masks the original failure.
          await this.armHopAlarm('alarm_claim_not_settled')
        }
      }
    })
  }

  /**
   * Re-read the entry row and decide whether it still authorizes this
   * transition (see the ScheduleAuthority contract above). Never throws:
   * any read failure degrades to 'unknown', which executeTransition treats
   * as fail-closed (throw → bounded alarm requeue).
   */
  private async readScheduleAuthority(
    db: ReturnType<typeof drizzle>,
    transition: PendingTransition
  ): Promise<ScheduleAuthority> {
    const unknown: ScheduleAuthority = {
      decision: 'unknown',
      entryStatus: null,
      entryTimestamp: null,
    }
    // Structurally incapable binding (no prepare — unit-test doubles, broken
    // env config): authority cannot be read by construction. Pass through
    // as 'authorized': in production the engine runs against the same
    // binding and fails there (bounded retry/exhaust), so no blind SUCCESSFUL
    // publish is possible; in tests the engine is stubbed and queue mechanics
    // stay exercisable. A capable binding whose query THROWS is 'unknown'
    // below and fails closed in executeTransition (W5-08).
    if (typeof (this.env.DB as unknown as { prepare?: unknown })?.prepare !== 'function') {
      return { decision: 'authorized', entryStatus: null, entryTimestamp: null }
    }
    try {
      const row = await db
        .select({
          status: entries.status,
          publishAt: entries.publishAt,
          unpublishAt: entries.unpublishAt,
        })
        .from(entries)
        .where(eq(entries.id, transition.entryId))
        .get()
      if (!row) {
        // Deleted entry: no row can authorize, but none can be published
        // over either — the engine fails ENTRY_NOT_FOUND and retries to
        // bounded exhaustion while the sweeper tears the intent down.
        // Pass through (pre-existing end-state, unchanged).
        return { decision: 'authorized', entryStatus: null, entryTimestamp: null }
      }
      const entryTimestamp =
        transition.transitionType === 'publish' ? row.publishAt : row.unpublishAt
      return {
        decision: entryAuthorizesTransition(row, transition) ? 'authorized' : 'aborted',
        entryStatus: row.status,
        entryTimestamp,
      }
    } catch (err) {
      logger.warn('scheduler_transition_authority_read_failed', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        scheduledAt: transition.scheduledAt,
        tenantScope: transition.tenantScope,
        error: err instanceof Error ? err.message : String(err),
      })
      return unknown
    }
  }

  /**
   * Execute a single transition via the command engine.
   *
   * The schedule row is re-checked first (execution-time authority): a
   * transition the entry no longer authorizes (cancelled or rescheduled since
   * it was armed, including through a lost /remove) is aborted as a terminal
   * no-op — logged and metered, never retried, never requeued.
   */
  private async executeTransition(transition: PendingTransition): Promise<void> {
    const db = drizzle(this.env.DB)

    const authority = await this.readScheduleAuthority(db, transition)
    if (authority.decision === 'aborted') {
      logger.warn('scheduler_transition_stale_aborted', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        scheduledAt: transition.scheduledAt,
        reason: 'entry_not_authorized',
        // Why the row no longer authorizes: cancelled (timestamp nulled),
        // rescheduled (timestamp moved) or moved out of the source status.
        entryStatus: authority.entryStatus,
        entryTimestamp: authority.entryTimestamp,
        // Q3: a dropped publish must be attributable to a tenant.
        tenantScope: transition.tenantScope,
        collectionSlug: transition.collectionSlug,
      })
      incrementMetric('scheduler_transition_aborted_stale_total', {
        transition_type: transition.transitionType,
      })
      return
    }

    if (authority.decision === 'unknown') {
      // Fail-closed (W5-08): authority could not be established (the D1 read
      // failed on a capable binding). Executing here would fire a possibly
      // cancelled/rescheduled transition blind. Throwing routes through the
      // alarm's bounded requeue (backoff, then exhausted-drop with metric);
      // a transient D1 outage recovers on retry instead of publishing over
      // a cancel that committed while the read was failing.
      logger.warn('scheduler_transition_authority_unknown', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        scheduledAt: transition.scheduledAt,
        tenantScope: transition.tenantScope,
        collectionSlug: transition.collectionSlug,
      })
      incrementMetric('scheduler_transition_authority_unknown_total', {
        transition_type: transition.transitionType,
      })
      throw new Error('schedule_authority_unknown')
    }

    // Build the command based on transition type
    const commandType = transition.transitionType === 'publish' ? 'publishNow' : 'unpublishNow'

    // Execute the command via the command engine.
    //
    // The engine reports command-level failures as a `{status:'failed'}`
    // result rather than throwing, so the return value MUST be inspected:
    // ignoring it would let a transient D1 error fall through to the "success"
    // path and permanently lose the transition (the alarm loop only re-queues
    // from its catch). Anything non-success is retryable here because
    // scheduler transitions never set `dryRun`, so no non-executed outcome
    // (dry_run) can be mistaken for a real one.
    const result = await executeCommand(
      {
        db,
        actor: {
          userId: 'system',
          source: 'scheduler' as const,
        },
        kv: this.env.CACHE,
        env: this.env,
        // Ticket 42: collect deferred work so the alarm can await it before
        // returning instead of leaving it on a killable detached promise.
        executionCtx: {
          waitUntil: (promise: Promise<unknown>) => {
            this.pendingDeferredWork.push(promise)
          },
        },
        // Thread tenant scope + sync channel from the queued transition.
        // Normalize scoreless rows to 'global' (the partition they were
        // queued in): handlers fail closed on undefined scope, so a scoped
        // 'global' here is what lets legacy/scopeless arms ever execute
        // instead of retrying to exhaustion (slice-14 P2-6).
        tenantScope: transition.tenantScope?.trim() || 'global',
        syncChannel: transition.tenantScope?.trim() || 'global',
      },
      {
        type: commandType,
        payload: {
          entryId: transition.entryId,
        },
        actor: {
          userId: 'system',
          source: 'scheduler',
        },
        timestamp: new Date().toISOString(),
        // Idempotency: collapses re-delivery of the SAME attempt. The attempt
        // number must be part of the key, otherwise a re-queued retry replays
        // the ledger row for this key and never executes (cached 'failed' /
        // CONCURRENT_REQUEST short-circuit).
        idempotencyKey: `sched_${transition.entryId}_${transition.scheduledAt}_${transition.transitionType}_${String(transition.retryCount ?? 0).padStart(2, '0')}`,
      }
    )

    if (result.status !== 'success') {
      throw new Error(result.error?.code ?? 'TRANSITION_FAILED')
    }

    if (transition.collectionSlug) {
      const locales = transition.locales && transition.locales.length > 0 ? transition.locales : ['en']
      // Best-effort (P3-8): the transition already committed. A failed KV
      // version bump must never convert success into a retry loop that
      // re-executes publishNow against an already-published entry.
      try {
        await Promise.all(
          locales.map((locale) =>
            kvService.incrementVersion(
              this.env.CACHE,
              transition.collectionSlug as string,
              locale,
              // Same normalization as the command ctx above: scopeless rows
              // live in the 'global' partition, so the version counter must
              // bump that bucket, not an undefined-scoped one (W5-08 P3).
              transition.tenantScope?.trim() || 'global'
            )
          )
        )
      } catch (err) {
        logger.warn('scheduler_version_bump_failed', {
          entryId: transition.entryId,
          collectionSlug: transition.collectionSlug,
          error: err instanceof Error ? err.message : String(err),
        })
        incrementMetric('scheduler_version_bump_failed_total', {
          transition_type: transition.transitionType,
        })
      }
    }
  }

  /**
   * Fetch handler for HTTP requests to the DO.
   * Used by the scheduler service to add/remove transitions.
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/add' && request.method === 'POST') {
      let body: {
        entryId: string
        transitionType: 'publish' | 'unpublish'
        scheduledAt: string
        collectionSlug?: string
        locales?: string[]
        tenantScope?: string
      }
      try {
        body = (await request.json()) as typeof body
      } catch {
        return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      // Validate at the boundary: NaN / unparseable / overflow scheduledAt
      // must be rejected, not enqueued (a NaN alarm silences the partition).
      const invalidFields: string[] = []
      if (!body || typeof body.entryId !== 'string' || body.entryId.length === 0) {
        invalidFields.push('entryId')
      }
      if (!body || (body.transitionType !== 'publish' && body.transitionType !== 'unpublish')) {
        invalidFields.push('transitionType')
      }
      if (!body || parseScheduledAtMs(body.scheduledAt) === null) {
        invalidFields.push('scheduledAt')
      }
      if (invalidFields.length > 0) {
        logger.error('scheduler_add_rejected', {
          entryId: body?.entryId,
          transitionType: body?.transitionType,
          scheduledAt: body?.scheduledAt,
          invalidFields,
        })
        return new Response(
          JSON.stringify({
            success: false,
            error: `Invalid transition fields: ${invalidFields.join(', ')}`,
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      }

      await this.addPendingTransition(body.entryId, body.transitionType, body.scheduledAt, {
        collectionSlug: body.collectionSlug,
        locales: body.locales,
        tenantScope: body.tenantScope,
      })

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/remove' && request.method === 'POST') {
      const body = (await request.json()) as {
        entryId: string
        transitionType: 'publish' | 'unpublish'
      }

      await this.removePendingTransition(body.entryId, body.transitionType)

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/queue' && request.method === 'GET') {
      const queue = await this.getQueue()

      return new Response(JSON.stringify({ queue }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return new Response('Not Found', { status: 404 })
  }
}
