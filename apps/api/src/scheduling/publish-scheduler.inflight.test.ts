/**
 * R6-Q regression tests: PublishScheduler DO queue durability + tenant attribution.
 *
 * Q1 (Medium, main): alarm() removed the claimed batch from durable storage
 * (saveQueue at the claim point) BEFORE executing anything; failures were
 * re-queued only in memory and became durable at the final save. An invocation
 * aborted between the two lost the claimed transitions from every record.
 * Fix: a durable inflight record (written before the queue shrink, deleted
 * after the batch is accounted for), merged back at the START of the next
 * alarm() (at-least-once re-arm), plus a bounded recovery alarm while a batch
 * is in flight so recovery never depends on an unrelated future /add.
 *
 * Q2 (Low): scheduleNextAlarm() deleted the alarm while a queue of ONLY
 * unparseable rows stayed in storage — a terminal state (alarm() could never
 * run again). Fix: drop those provably-unexecutable rows with the same
 * drop-with-log contract alarm() uses, so the stored layout converges to
 * empty-or-armed. Rows that are merely not-yet-due stay armed and untouched.
 *
 * Q3 (High, log-fields half): scheduler_transition_invalid_dropped,
 * scheduler_transition_exhausted and scheduler_alarm_invalid_transition now
 * carry tenantScope + collectionSlug, so a stranded publish is attributable.
 * (The reconcile/health endpoint is deliberately NOT built here — follow-up.)
 *
 * Re-merge safety (idempotency determination, see report): inflight rows are
 * re-queued with UNCHANGED retryCount, so their engine idempotency key
 * `sched_<entryId>_<scheduledAt>_<type>_<attempt>` (publish-scheduler.do.ts)
 * replays the terminal ledger outcome instead of re-executing a committed
 * command; a re-run past a stuck-'pending' slot is rejected by
 * validateTransition (already in target status). These tests pin the key
 * preservation; the engine-side absorption is pinned where it lives.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { type PendingTransition, PublishScheduler } from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))
vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn().mockResolvedValue(1) },
}))

const mockLoggerError = vi.fn()
const mockLoggerWarn = vi.fn()
vi.mock('@/observability/logger', () => ({
  logger: { error: mockLoggerError, warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn() },
}))

const INFLIGHT_KEY = 'pending_transitions_inflight'
const QUEUE_KEY = 'pending_transitions'

type InflightRecord = { claimedAt: string; transitions: PendingTransition[] }

type MockOptions = {
  /** Simulate the invocation CPU wall: every storage write throws once true. */
  abortWrites?: () => boolean
}

/** Harness per publish-scheduler.batching.test.ts, exposing the inflight record. */
class MockDOState {
  storageMap = new Map<string, unknown>()
  alarmTime: number | null = null

  private opts: MockOptions

  blockConcurrencyWhile = vi.fn(async <T>(callback: () => Promise<T>): Promise<T> => callback())

  storage: DurableObjectState['storage']

  constructor(opts: MockOptions = {}) {
    this.opts = opts
    this.storage = {
      get: vi.fn(async (key: string) => this.storageMap.get(key)),
      put: vi.fn(async (key: string, value: unknown) => {
        if (this.opts.abortWrites?.()) {
          throw new Error('invocation exceeded CPU budget - storage write aborted')
        }
        this.storageMap.set(key, value)
      }),
      delete: vi.fn(async (key: string) => {
        this.storageMap.delete(key)
      }),
      setAlarm: vi.fn(async (time: number) => {
        this.alarmTime = time
      }),
      deleteAlarm: vi.fn(async () => {
        this.alarmTime = null
      }),
      getAlarm: vi.fn(async () => this.alarmTime),
    } as unknown as DurableObjectState['storage']
  }

  setQueue(queue: PendingTransition[]): void {
    this.storageMap.set(QUEUE_KEY, queue)
  }

  getQueue(): PendingTransition[] {
    return (this.storageMap.get(QUEUE_KEY) as PendingTransition[]) ?? []
  }

  inflightRecord(): InflightRecord | undefined {
    return this.storageMap.get(INFLIGHT_KEY) as InflightRecord | undefined
  }

  records(): Array<[string, unknown]> {
    return [...this.storageMap.entries()]
  }
}

function makeScheduler(state: MockDOState): PublishScheduler {
  return new PublishScheduler(state as unknown as DurableObjectState, {
    DB: {},
    CACHE: {},
  } as unknown as Env)
}

function transition(index: number, scheduledAt: string): PendingTransition {
  return {
    entryId: `entry-${String(index).padStart(5, '0')}`,
    transitionType: 'publish',
    scheduledAt,
    collectionSlug: 'posts',
    locales: ['en'],
    tenantScope: 'tenant-acme-corp',
  }
}

function loggedEvents(event: string): Array<Record<string, unknown>> {
  return mockLoggerError.mock.calls
    .filter((call) => call[0] === event)
    .map((call) => call[1] as Record<string, unknown>)
}

const successResult = { commandId: 'cmd-ok', type: 'publishNow', status: 'success' }
const failedResult = {
  commandId: 'cmd-fail',
  type: 'publishNow',
  status: 'failed',
  error: { code: 'TRANSIENT_D1', message: 'database busy' },
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('Q1: alarm claim is durable across a mid-batch abort', () => {
  it('an aborted invocation leaves the claimed batch in an inflight record that the next alarm recovers and executes', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const due = Array.from({ length: 25 }, (_, i) => transition(i, past))

    // Simulated CPU wall: the claim-time writes land (queue shrinks, inflight
    // record is written, recovery alarm is armed), 10 transitions execute,
    // then every storage write throws before the final save.
    let wall = false
    let attempted = 0
    mockExecuteCommand.mockImplementation(() => {
      attempted++
      if (attempted === 11) wall = true
      return Promise.resolve(successResult)
    })
    const abortingState = new MockDOState({ abortWrites: () => wall })
    abortingState.setQueue(due)
    const abortingScheduler = makeScheduler(abortingState)

    await expect(abortingScheduler.alarm()).rejects.toThrow(/aborted/i)

    // Pre-change this record does not exist: the 25 claimed rows were in
    // neither the queue (shrunk at the claim save) nor any retry record
    // (re-queued transitions only reached storage at the final, aborted save).
    const inflight = abortingState.inflightRecord()
    expect(inflight, 'claimed batch must survive in the inflight record').toBeDefined()
    expect(inflight?.transitions.map((t) => t.entryId).sort()).toEqual(
      due.map((t) => t.entryId).sort()
    )
    expect(abortingState.getQueue()).toHaveLength(0)
    // Recovery must not wait for an unrelated /add: while a batch is in
    // flight an alarm is armed within the recovery window. Pre-change the
    // claim path deleted the alarm (queue was empty after the claim).
    expect(abortingState.alarmTime, 'recovery alarm must be armed').not.toBeNull()
    expect(abortingState.alarmTime as number).toBeGreaterThan(Date.now())
    // The batch is accounted for: present in inflight, absent from the queue.
    expect((inflight?.transitions.length ?? 0) + abortingState.getQueue().length).toBe(25)

    // Next alarm (fresh healthy invocation over the same storage): the batch
    // is merged back and re-executed — at-least-once, not silently absent.
    const recoveredState = new MockDOState()
    for (const [k, v] of abortingState.records()) recoveredState.storageMap.set(k, v)
    const recoveryScheduler = makeScheduler(recoveredState)
    const callsBefore = mockExecuteCommand.mock.calls.length
    mockExecuteCommand.mockResolvedValue(successResult)

    await recoveryScheduler.alarm()

    const recoveryKeys = mockExecuteCommand.mock.calls
      .slice(callsBefore)
      .map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey)
    expect(recoveryKeys.length).toBe(25)
    expect(recoveryKeys.sort()).toEqual(
      due
        .map((t) => `sched_${t.entryId}_${t.scheduledAt}_${t.transitionType}_00`)
        .sort()
    )
    // The merge preserved attempt identity (same key → the engine's terminal
    // ledger outcome absorbs the replay instead of double-publishing).
    expect(recoveryKeys.every((key) => key.endsWith('_00'))).toBe(true)
    // Clean completion: batch left the inflight record and the queue.
    expect(recoveredState.inflightRecord()).toBeUndefined()
    expect(recoveredState.getQueue()).toHaveLength(0)
    expect(recoveredState.alarmTime).toBeNull()
  })

  it('the inflight record exists during execution and is deleted on the clean path (3 sequential alarms, no accumulation)', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new MockDOState()
    const scheduler = makeScheduler(state)
    const snapshots: Array<number | undefined> = []
    mockExecuteCommand.mockImplementation(() => {
      // Peek at durable state mid-batch: the claim record must be there.
      snapshots.push(state.inflightRecord()?.transitions.length)
      return Promise.resolve(successResult)
    })

    for (let round = 0; round < 3; round++) {
      const batch = Array.from({ length: 25 }, (_, i) => transition(round * 100 + i, past))
      state.setQueue(batch)

      await scheduler.alarm()

      // Pre-change: snapshots stay empty because no such record is ever written.
      expect(
        snapshots.length,
        'inflight record must be visible while the batch executes'
      ).toBeGreaterThanOrEqual((round + 1) * 25)
      expect(snapshots.slice(round * 25, (round + 1) * 25)).toEqual(
        Array.from({ length: 25 }, () => 25)
      )
      // Clean path: the record is deleted once the batch is accounted for.
      expect(state.inflightRecord(), `round ${round} left a stale inflight record`).toBeUndefined()
      expect(state.storageMap.has(INFLIGHT_KEY)).toBe(false)
      expect(state.getQueue()).toHaveLength(0)
      expect(state.alarmTime).toBeNull()
    }

    // No accumulation: across three full claim/delete cycles no inflight-shaped
    // record remains in storage at all.
    for (const [key] of state.records()) {
      expect(key.startsWith(INFLIGHT_KEY), `record ${key} accumulated`).not.toBe(INFLIGHT_KEY)
    }
  })
})

describe('Q2: non-empty queue + deleted alarm is no longer terminal', () => {
  it('an all-poison queue converges to empty storage with drop logs carrying tenantScope', async () => {
    const state = new MockDOState()
    state.setQueue([
      {
        entryId: 'poison-a',
        transitionType: 'publish',
        scheduledAt: 'not-a-date',
        tenantScope: 'tenant-alpha',
        collectionSlug: 'posts',
      },
      {
        entryId: 'poison-b',
        transitionType: 'unpublish',
        scheduledAt: '+275761-01-01T00:00:00.000Z',
        tenantScope: 'tenant-beta',
      },
    ])
    const scheduler = makeScheduler(state)

    // Exercise scheduleNextAlarm through a public re-arm path (remove of a
    // nonexistent entry leaves the poison rows in the queue).
    await scheduler.removePendingTransition('ghost', 'publish')

    // Pre-change: both rows stayed stored forever with no alarm to drain them.
    expect(state.getQueue(), 'unexecutable rows must be pruned, not kept').toHaveLength(0)
    expect(state.alarmTime).toBeNull()

    const invalid = loggedEvents('scheduler_alarm_invalid_transition')
    expect(invalid).toHaveLength(2)
    expect(invalid[0]).toEqual(
      expect.objectContaining({ entryId: 'poison-a', tenantScope: 'tenant-alpha' })
    )
    expect(invalid[1]).toEqual(
      expect.objectContaining({ entryId: 'poison-b', tenantScope: 'tenant-beta' })
    )
    expect(loggedEvents('scheduler_alarm_no_valid_transitions')).toEqual([
      expect.objectContaining({
        queueSize: 2,
        droppedCount: 2,
        tenantScopes: expect.arrayContaining(['tenant-alpha', 'tenant-beta']),
      }),
    ])
  })

  it('a mixed poison+valid queue keeps the valid row and stays armed for it (not-yet-due rows are never discarded)', async () => {
    const future = new Date(Date.now() + 120_000).toISOString()
    const state = new MockDOState()
    state.setQueue([
      {
        entryId: 'poison',
        transitionType: 'publish',
        scheduledAt: 'garbage',
        tenantScope: 'tenant-gamma',
      },
      transition(1, future),
    ])
    const scheduler = makeScheduler(state)

    await scheduler.removePendingTransition('ghost', 'publish')

    // The valid row could still fire: it stays queued and the alarm points at it.
    expect(state.alarmTime).toBe(Date.parse(future))
    expect(state.getQueue().map((t) => t.entryId)).toContain('entry-00001')
    expect(state.inflightRecord()).toBeUndefined()
  })
})

describe('Q3: strand events carry tenant attribution', () => {
  it('scheduler_transition_invalid_dropped includes tenantScope and collectionSlug', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new MockDOState()
    state.setQueue([
      {
        entryId: 'poison',
        transitionType: 'publish',
        scheduledAt: 'not-a-date',
        tenantScope: 'tenant-delta',
        collectionSlug: 'pages',
      },
      transition(2, past),
    ])
    const scheduler = makeScheduler(state)
    mockExecuteCommand.mockResolvedValue(successResult)

    await scheduler.alarm()

    const dropped = loggedEvents('scheduler_transition_invalid_dropped')
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toEqual(
      expect.objectContaining({
        entryId: 'poison',
        tenantScope: 'tenant-delta',
        collectionSlug: 'pages',
      })
    )
  })

  it('scheduler_transition_exhausted includes tenantScope, collectionSlug and scheduledAt', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new MockDOState()
    state.setQueue([
      {
        entryId: 'entry-x',
        transitionType: 'unpublish',
        scheduledAt: past,
        collectionSlug: 'posts',
        tenantScope: 'tenant-epsilon',
        retryCount: 9, // next failure is attempt 10 === TRANSITION_MAX_RETRIES
      },
    ])
    const scheduler = makeScheduler(state)
    mockExecuteCommand.mockResolvedValue(failedResult)

    await scheduler.alarm()

    const exhausted = loggedEvents('scheduler_transition_exhausted')
    expect(exhausted).toHaveLength(1)
    expect(exhausted[0]).toEqual(
      expect.objectContaining({
        entryId: 'entry-x',
        retryCount: 10,
        tenantScope: 'tenant-epsilon',
        collectionSlug: 'posts',
        scheduledAt: past,
      })
    )
    expect(state.getQueue()).toHaveLength(0)
    expect(state.inflightRecord()).toBeUndefined()
  })

  it('a stale inflight record is merged, logged per-row with tenantScope, and executed exactly once', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new MockDOState()
    state.storageMap.set(INFLIGHT_KEY, {
      claimedAt: past,
      transitions: [
        {
          entryId: 'entry-z',
          transitionType: 'publish',
          scheduledAt: past,
          tenantScope: 'tenant-zeta',
        },
      ],
    } satisfies InflightRecord)
    mockExecuteCommand.mockResolvedValue(successResult)
    const scheduler = makeScheduler(state)

    await scheduler.alarm()

    const warnCalls = mockLoggerWarn.mock.calls.filter(
      (c) => c[0] === 'scheduler_inflight_batch_recovered'
    )
    expect(warnCalls).toHaveLength(1)
    const payload = warnCalls[0]![1] as {
      count: number
      transitions: Array<{ entryId: string; tenantScope: string }>
    }
    expect(payload.count).toBe(1)
    expect(payload.transitions[0]).toEqual(
      expect.objectContaining({ entryId: 'entry-z', tenantScope: 'tenant-zeta' })
    )
    // The recovered row executed once (at-least-once) and storage converged.
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    expect(
      (mockExecuteCommand.mock.calls[0]![1] as { idempotencyKey: string }).idempotencyKey
    ).toContain('sched_entry-z_')
    expect(state.inflightRecord()).toBeUndefined()
    expect(state.getQueue()).toHaveLength(0)
  })

  it('removePendingTransition cancels a row that only exists in a stale inflight record', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new MockDOState()
    state.storageMap.set(INFLIGHT_KEY, {
      claimedAt: past,
      transitions: [
        {
          entryId: 'entry-cancel',
          transitionType: 'publish',
          scheduledAt: past,
          tenantScope: 'tenant-eta',
        },
      ],
    } satisfies InflightRecord)
    mockExecuteCommand.mockResolvedValue(successResult)
    const scheduler = makeScheduler(state)

    await scheduler.removePendingTransition('entry-cancel', 'publish')
    await scheduler.alarm()

    // A cancelled transition must never be resurrected by the inflight merge.
    expect(mockExecuteCommand).not.toHaveBeenCalled()
    expect(state.getQueue()).toHaveLength(0)
    expect(state.inflightRecord()).toBeUndefined()
  })
})
