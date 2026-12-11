/**
 * Regression tests: the DO alarm horizon (Cloudflare rejects a Durable Object
 * alarm scheduled more than ~1 year into the future).
 *
 * Defect A (HIGH): `scheduleNextAlarm` took `earliest = Math.min(due)` over the
 * whole queue and called `setAlarm(earliest)` with NO horizon bound, and
 * nothing on the schedule path capped `publishAt`/`scheduledAt`
 * (`isValidScheduleAt` only checks that the string parses;
 * packages/schemas/src/commands.ts:4 declares `timestamp = String({minLength:1})`).
 * So "publish this in 2100" made `setAlarm` THROW:
 *  - `/add` -> `addPendingTransition` persists the queue (saveQueue) BEFORE
 *    arming (scheduleNextAlarm), so the throw left a stored transition with
 *    NO alarm — nothing reconciles that state except an unrelated later /add.
 *  - `alarm()` -> the throw lands BETWEEN the inflight write / queue removal
 *    and the recovery arm, so the claimed batch stayed in QUEUE_INFLIGHT_KEY
 *    with no armed alarm, and the inflight merge only ever runs INSIDE
 *    alarm(). Permanent silent loss of those publishes, not a delay.
 *
 * Chosen behavior (documented in the fix): the DO ACCEPTS a far-future row and
 * arms a BOUNDED "hop" alarm (min(due, now + MAX_ALARM_HORIZON_MS)). Each hop
 * re-enters alarm(), finds the row not-yet-due and re-arms, so the row
 * converges to an exact-time alarm once it is inside the horizon — nothing is
 * dropped and the platform limit is never hit.
 * Rejecting at `/add` was rejected on evidence: `notifySchedule` consumes the
 * body WITHOUT checking status (scheduler.service.ts:195-196) and both callers
 * then `markDone` the intent, so a 4xx there turns a delayed publish into a
 * silently dropped one.
 *
 * Fix for Defect B: `alarm()` arms its inflight-recovery alarm from a `finally`
 * guard, so any throw after the claim (including a platform/storage rejection
 * of setAlarm itself) still leaves an armed alarm and the batch retries.
 *
 * Harness fidelity: the fake below REJECTS an over-horizon setAlarm the way
 * the platform does — a fake that always accepts setAlarm cannot express this
 * bug, so the first two tests pin the fake itself. `blockConcurrencyWhile` is
 * a real exclusive lock (publish-scheduler.stale-authority.test.ts idiom).
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { type PendingTransition, PublishScheduler } from './publish-scheduler.do'
import * as schedulerModule from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))
vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn(async () => 1) },
}))
const mockLoggerError = vi.fn()
const mockLoggerWarn = vi.fn()
vi.mock('@/observability/logger', () => ({
  logger: { error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn() },
}))

/** Cloudflare's documented DO alarm ceiling: ~1 year from now. */
const PLATFORM_ALARM_WINDOW_MS = 365 * 24 * 60 * 60 * 1000
const FAR_FUTURE = new Date('2100-01-01T00:00:00.000Z').toISOString()
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * DO storage stand-in that reproduces the platform's alarm rejection, plus an
 * injectable "the arm itself fails" window for the non-stranding test.
 */
class PlatformState {
  storageMap = new Map<string, unknown>()
  alarmTime: number | null = null
  /** setAlarm calls that were REJECTED (never recorded as armed). */
  rejectedAlarmTimes: number[] = []
  setAlarmCalls = 0
  /** Number of upcoming setAlarm calls that throw (platform/storage error). */
  failNextSetAlarms = 0
  /** Simulated platform ceiling; tightened by the interception test below. */
  platformWindowMs = PLATFORM_ALARM_WINDOW_MS
  private lock: Promise<unknown> = Promise.resolve()

  blockConcurrencyWhile = vi.fn(<T>(callback: () => Promise<T>): Promise<T> => {
    const run = this.lock.then(callback, callback)
    this.lock = run.catch(() => {})
    return run
  })

  storage = {
    get: vi.fn(async (key: string) => this.storageMap.get(key)),
    put: vi.fn(async (key: string, value: unknown) => {
      this.storageMap.set(key, value)
    }),
    delete: vi.fn(async (key: string) => {
      this.storageMap.delete(key)
    }),
    deleteAlarm: vi.fn(async () => {
      this.alarmTime = null
    }),
    setAlarm: vi.fn(async (time: number | Date) => {
      const ms = time instanceof Date ? time.getTime() : time
      this.setAlarmCalls++
      if (this.failNextSetAlarms > 0) {
        this.failNextSetAlarms--
        throw new Error('Durable Object storage failure (injected)')
      }
      // Platform behavior: more than ~1 year out is rejected outright.
      if (!Number.isFinite(ms) || ms - Date.now() > this.platformWindowMs) {
        this.rejectedAlarmTimes.push(ms)
        throw new Error(
          'Failed: Durable Object alarms must be scheduled no more than one year in the future'
        )
      }
      this.alarmTime = ms
    }),
    getAlarm: vi.fn(async () => this.alarmTime),
  } as unknown as DurableObjectState['storage']

  setQueue(queue: PendingTransition[]): void {
    this.storageMap.set('pending_transitions', queue)
  }

  getQueue(): PendingTransition[] {
    return (this.storageMap.get('pending_transitions') as PendingTransition[]) ?? []
  }

  getInflight(): { claimedAt: string; transitions: PendingTransition[] } | undefined {
    return this.storageMap.get('pending_transitions_inflight') as never
  }
}

function addRequest(body: unknown): Request {
  return new Request('http://internal/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function publish(entryId: string, scheduledAt: string): PendingTransition {
  return { entryId, transitionType: 'publish', scheduledAt, tenantScope: 'global' }
}

describe('alarm-horizon test fake fidelity', () => {
  it('the fake rejects an over-horizon setAlarm and accepts an inside-horizon one', async () => {
    const state = new PlatformState()
    await expect(state.storage.setAlarm(Date.now() + 400 * DAY_MS)).rejects.toThrow(/one year/)
    expect(state.alarmTime).toBeNull()
    expect(state.rejectedAlarmTimes).toHaveLength(1)

    const inside = Date.now() + 300 * DAY_MS
    await state.storage.setAlarm(inside)
    expect(state.alarmTime).toBe(inside)
  })

  it('the fake intercepts a real production arm, not just a hand-called setAlarm', async () => {
    const state = new PlatformState()
    const scheduler = new PublishScheduler(state as unknown as DurableObjectState, {
      DB: {},
      CACHE: {},
    } as unknown as Env)

    // Tighten the simulated platform ceiling to one hour and arm through
    // scheduleNextAlarm (via a no-op /remove, the existing re-arm idiom in
    // publish-scheduler.validation.test.ts). A +2 day row MUST be refused by
    // the fake: the production value reaches the platform check, so a clamp
    // regression cannot hide behind a permissive fake.
    state.platformWindowMs = 60 * 60 * 1000
    const distant = new Date(Date.now() + 2 * DAY_MS).toISOString()
    state.setQueue([publish('distant', distant)])
    await scheduler.removePendingTransition('ghost', 'publish').catch(() => {})

    expect(state.rejectedAlarmTimes).toEqual([Date.parse(distant)])
    expect(state.alarmTime).toBeNull()

    // Same queue under the real ~1 year ceiling: the arm is accepted, because
    // scheduleNextAlarm clamps to MAX_ALARM_HORIZON_MS before calling it.
    state.platformWindowMs = PLATFORM_ALARM_WINDOW_MS
    state.rejectedAlarmTimes = []
    await scheduler.removePendingTransition('ghost', 'publish')
    expect(state.rejectedAlarmTimes).toEqual([])
    expect(state.alarmTime).toBe(Date.parse(distant))
  })
})

describe('PublishScheduler: far-future transitions never wedge the partition', () => {
  let state: PlatformState
  let scheduler: PublishScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    state = new PlatformState()
    scheduler = new PublishScheduler(state as unknown as DurableObjectState, {
      DB: {},
      CACHE: {},
    } as unknown as Env)
    mockExecuteCommand.mockResolvedValue({ commandId: 'cmd-1', status: 'success' })
  })

  it('/add with a year-2100 publishAt stores the row AND leaves an alarm inside the platform horizon', async () => {
    const before = Date.now()
    const response = await scheduler.fetch(
      addRequest({ entryId: 'far', transitionType: 'publish', scheduledAt: FAR_FUTURE })
    )

    expect(response.status).toBe(200)
    expect(state.getQueue()).toEqual([expect.objectContaining({ entryId: 'far' })])
    // Armed, bounded, and in the future: never a platform-rejected arm, never
    // a stored row with no alarm.
    expect(state.alarmTime).not.toBeNull()
    expect(state.alarmTime as number).toBeLessThanOrEqual(before + PLATFORM_ALARM_WINDOW_MS)
    expect(state.alarmTime as number).toBeGreaterThan(before)
    expect(state.rejectedAlarmTimes).toEqual([])
  })

  it('scheduleNextAlarm clamps instead of throwing when a queue row is beyond the horizon', async () => {
    const before = Date.now()
    state.setQueue([publish('far', FAR_FUTURE), publish('near', new Date(Date.now() + DAY_MS).toISOString())])

    await expect(scheduler.removePendingTransition('ghost', 'publish')).resolves.toBeUndefined()
    const after = Date.now()

    // Window, not exact equality: the armed time derives from the scheduler's
    // own Date.now() (and the near row's due time), so pinning
    // `Date.now() + DAY_MS` here flakes whenever a millisecond ticks between
    // arming and asserting under full-suite load. Both inputs are captured
    // inside [before, after], so the clamp lands in [before, after] + DAY_MS.
    expect(state.alarmTime).not.toBeNull()
    expect(state.alarmTime as number).toBeGreaterThanOrEqual(before + DAY_MS)
    expect(state.alarmTime as number).toBeLessThanOrEqual(after + DAY_MS)
    expect(state.rejectedAlarmTimes).toEqual([])
  })

  it('a clamped arm is logged so the hop is observable, and the row is not dropped', async () => {
    state.setQueue([publish('far', FAR_FUTURE)])

    await scheduler.removePendingTransition('ghost', 'publish')

    expect(state.getQueue()).toHaveLength(1)
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'scheduler_alarm_horizon_clamped',
      expect.objectContaining({ entryId: 'far' })
    )
  })

  it('the hop is bounded by a named constant that stays inside the platform limit', () => {
    const horizon = (schedulerModule as unknown as { MAX_ALARM_HORIZON_MS?: number })
      .MAX_ALARM_HORIZON_MS
    expect(typeof horizon).toBe('number')
    expect(horizon as number).toBeGreaterThan(0)
    expect(horizon as number).toBeLessThanOrEqual(PLATFORM_ALARM_WINDOW_MS)
  })
})

describe('PublishScheduler: a failing arm cannot strand an inflight batch', () => {
  let state: PlatformState
  let scheduler: PublishScheduler
  let dueIso: string
  let laterIso: string

  beforeEach(() => {
    vi.clearAllMocks()
    state = new PlatformState()
    scheduler = new PublishScheduler(state as unknown as DurableObjectState, {
      DB: {},
      CACHE: {},
    } as unknown as Env)
    dueIso = new Date(Date.now() - 10_000).toISOString()
    laterIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    mockExecuteCommand.mockResolvedValue({ commandId: 'cmd-1', status: 'success' })
  })

  it('DEFECT B: setAlarm throwing at the claim-time re-arm still leaves an armed alarm + retry', async () => {
    // The due row is claimed (persisted out of the queue, into the inflight
    // record) and the very next action is scheduleNextAlarm -> setAlarm.
    state.setQueue([publish('due', dueIso), publish('later', laterIso)])
    state.failNextSetAlarms = 1

    await expect(scheduler.alarm()).rejects.toThrow(/injected/)

    // Before the fix: alarmTime is null here — the claimed batch lives only in
    // QUEUE_INFLIGHT_KEY and the merge that rescues it runs only inside
    // alarm(), so nothing ever wakes this partition again.
    expect(state.alarmTime).not.toBeNull()
    expect(state.getInflight()).toBeTruthy()
    // The recovery arm must point at the bounded recovery window, not year 2100.
    expect(state.alarmTime as number).toBeLessThanOrEqual(Date.now() + 10 * 60_000)

    // The batch is retried, not stranded: the next alarm() merges the inflight
    // claim back and executes it.
    state.failNextSetAlarms = 0
    await scheduler.alarm()
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ payload: expect.objectContaining({ entryId: 'due' }) })
    )
  })

  it('a clean batch keeps its exact next-due arm (the finally guard does not shorten it)', async () => {
    state.setQueue([publish('due', dueIso), publish('later', laterIso)])

    await scheduler.alarm()

    expect(state.alarmTime).toBe(Date.parse(laterIso))
    expect(state.getInflight()).toBeUndefined()
  })

  it('a throw after the claim is logged loudly, matching the existing alarm idiom', async () => {
    state.setQueue([publish('due', dueIso), publish('later', laterIso)])
    state.failNextSetAlarms = 1

    await scheduler.alarm().catch(() => {})

    expect(mockLoggerError).toHaveBeenCalledWith(
      'scheduler_alarm_arm_recovery_after_failure',
      expect.objectContaining({ claimed: 1, inflightTransitions: 1 })
    )
  })
})
