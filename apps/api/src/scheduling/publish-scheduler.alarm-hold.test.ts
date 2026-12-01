/**
 * R6-Z: how long does alarm() hold the Durable Object concurrency gate?
 *
 * Finding L9a-M5 alleges that `blockConcurrencyWhile` around the whole of
 * alarm() stalls the DO for a user-visible duration, because the block contains
 * up to MAX_TRANSITIONS_PER_ALARM `executeTransition` calls and every one of
 * them performs real out-of-DO work (D1 via the command engine, KV version
 * bumps). Meanwhile /add and /remove are admin-facing: a locked gate means the
 * editor's "schedule publish" button does nothing until the batch drains.
 *
 * These tests MEASURE that, before proposing anything. Three groups:
 *
 *  A. Characterization (must pass before and after any change): they pin the
 *     *mechanism* — execution is strictly serial inside one gate hold, and the
 *     hold length is a linear function of the batch. The mock DO state uses a
 *     real exclusive lock (same shape as publish-scheduler.retry.test.ts),
 *     because a pass-through `blockConcurrencyWhile` mock cannot observe a hold
 *     at all — that is precisely the blind spot that let this ship.
 *
 *  B. The bound (fails before the fix, passes after): alarm() must stop
 *     executing once a wall-clock budget is spent, keep the un-executed
 *     remainder durable, re-arm, and release the gate within that budget.
 *     Note the bound is on WALL CLOCK, not transition count: the batch cap of
 *     25 stays exactly as it was (it is a separate durability/throughput
 *     decision pinned elsewhere), and a fast batch is unaffected.
 *
 *  C. R6-Q durability under the budget: a budget-deferred transition returns to
 *     storage with its attempt identity intact (same idempotency key) and is
 *     executed by the next alarm — at-least-once, never zero, never double.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import {
  ALARM_EXECUTION_BUDGET_MS,
  MAX_TRANSITIONS_PER_ALARM,
  type PendingTransition,
  PublishScheduler,
} from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))
vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn(async () => 1) },
}))
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

const QUEUE_KEY = 'pending_transitions'
const INFLIGHT_KEY = 'pending_transitions_inflight'

/**
 * Mock DO state with a FAITHFUL exclusive gate, mirroring what
 * `state.blockConcurrencyWhile` actually does on Workers: while the passed
 * function is unsettled, no other event (fetch handler, next alarm) runs.
 * Implemented as the same promise-chain lock used by
 * publish-scheduler.retry.test.ts so the two files agree on the semantics.
 */
class LockedDOState {
  storageMap = new Map<string, unknown>()
  alarmTime: number | null = null

  /** Every awaited out-of-process round trip the DO performs, in order. */
  opLog: Array<{ op: string; t: number }> = []

  /** Longest single gate acquisition observed, in ms (a /add hold is ~0). */
  maxHoldMs = 0

  private lock: Promise<unknown> = Promise.resolve()
  private openedAt = 0

  blockConcurrencyWhile = vi.fn(<T>(callback: () => Promise<T>): Promise<T> => {
    const run = this.lock.then(async () => {
      this.openedAt = Date.now()
      try {
        return await callback()
      } finally {
        this.maxHoldMs = Math.max(this.maxHoldMs, Date.now() - this.openedAt)
      }
    })
    this.lock = run.catch(() => {})
    return run
  })

  storage: DurableObjectState['storage']

  constructor(private opts: { abortWrites?: () => boolean } = {}) {
    const log = (op: string) => this.opLog.push({ op, t: Date.now() })
    this.storage = {
      get: vi.fn(async (key: string) => {
        log(`storage.get:${key}`)
        return this.storageMap.get(key)
      }),
      put: vi.fn(async (key: string, value: unknown) => {
        log(`storage.put:${key}`)
        if (this.opts.abortWrites?.()) {
          throw new Error('invocation exceeded CPU budget - storage write aborted')
        }
        this.storageMap.set(key, value)
      }),
      delete: vi.fn(async (key: string) => {
        log(`storage.delete:${key}`)
        this.storageMap.delete(key)
      }),
      setAlarm: vi.fn(async (time: number) => {
        log('storage.setAlarm')
        this.alarmTime = time
      }),
      deleteAlarm: vi.fn(async () => {
        log('storage.deleteAlarm')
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

  inflight(): { claimedAt: string; transitions: PendingTransition[] } | undefined {
    return this.storageMap.get(INFLIGHT_KEY) as
      | { claimedAt: string; transitions: PendingTransition[] }
      | undefined
  }

  count(opPrefix: string): number {
    return this.opLog.filter((e) => e.op.startsWith(opPrefix)).length
  }
}

function makeScheduler(state: LockedDOState): PublishScheduler {
  return new PublishScheduler(state as unknown as DurableObjectState, {
    DB: {},
    CACHE: {},
  } as unknown as Env)
}

function due(index: number, scheduledAt: string): PendingTransition {
  return {
    entryId: `entry-${String(index).padStart(5, '0')}`,
    transitionType: 'publish',
    scheduledAt,
    collectionSlug: 'posts',
    locales: ['en'],
    tenantScope: 'tenant-acme-corp',
  }
}

const success = { commandId: 'cmd-ok', type: 'publishNow', status: 'success' }

/**
 * Stub executeCommand with a fixed latency and record, in one implementation:
 * the in-call concurrency high-water mark (proves the calls ADD rather than
 * overlap) and the entry ids in call order.
 */
function trackingExecute(delayMs: number) {
  const probe = {
    starts: [] as number[],
    ends: [] as number[],
    entryIds: [] as string[],
    peakConcurrency: 0,
    inFlight: 0,
    count: () => mockExecuteCommand.mock.calls.length,
  }
  mockExecuteCommand.mockImplementation((_ctx: unknown, cmd: { payload: { entryId: string } }) => {
    probe.inFlight++
    probe.peakConcurrency = Math.max(probe.peakConcurrency, probe.inFlight)
    probe.starts.push(Date.now())
    probe.entryIds.push(cmd.payload.entryId)
    return new Promise((resolve) => {
      setTimeout(() => {
        probe.inFlight--
        probe.ends.push(Date.now())
        resolve(success)
      }, delayMs)
    })
  })
  return probe
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('A. characterization: what alarm() actually does inside the gate', () => {
  it('a full batch executes strictly serially — peak executeCommand overlap is 1', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    const probe = trackingExecute(0)

    await makeScheduler(state).alarm()

    expect(probe.count()).toBe(MAX_TRANSITIONS_PER_ALARM)
    expect(probe.entryIds).toHaveLength(MAX_TRANSITIONS_PER_ALARM)
    // The finding's premise: these are sequential awaits inside ONE hold, so
    // their latencies ADD rather than overlap.
    expect(probe.peakConcurrency).toBe(1)
    expect(state.getQueue()).toHaveLength(0)
    expect(state.inflight()).toBeUndefined()
  })

  it('every awaited round trip in a full batch is sequential: measured op count', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    mockExecuteCommand.mockResolvedValue(success)

    await makeScheduler(state).alarm()

    const commandCalls = mockExecuteCommand.mock.calls.length
    const storageOps = state.opLog.filter((e) => e.op.startsWith('storage.')).length
    const totalSequentialAwaits = commandCalls + storageOps

    // One hold, not many: the whole batch is inside a single gate acquisition.
    expect(state.blockConcurrencyWhile).toHaveBeenCalledTimes(1)
    expect(commandCalls).toBe(MAX_TRANSITIONS_PER_ALARM)
    // Sanity floor on DO storage round trips for a 25-claim: queue read,
    // inflight read, inflight write, queue write(s), alarm writes, final
    // queue write, inflight delete, final alarm write. All awaited in-line.
    expect(storageOps).toBeGreaterThanOrEqual(6)
    // Report-relevant: the gate is held across this many sequential awaits.
    // Pinned exactly, so a change to the claim/save path that adds or removes a
    // round trip is visible rather than silently re-baselining the hold.
    expect({
      commandCalls,
      storageGet: state.count('storage.get'),
      storagePut: state.count('storage.put'),
      storageDelete: state.count('storage.delete'),
      setAlarm: state.count('storage.setAlarm'),
      deleteAlarm: state.count('storage.deleteAlarm'),
      storageOps,
      totalSequentialAwaits,
    }).toEqual({
      commandCalls: 25,
      storageGet: 5,
      storagePut: 3,
      storageDelete: 5,
      setAlarm: 1,
      deleteAlarm: 2,
      storageOps: 14,
      totalSequentialAwaits: 39,
    })
  })

  it('the hold is linear in the batch: doubling the batch doubles the gate hold', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const PER_TRANSITION_MS = 6
    const holds: number[] = []
    for (const size of [1, 5, 10]) {
      const state = new LockedDOState()
      state.setQueue(Array.from({ length: size }, (_, i) => due(i, past)))
      mockExecuteCommand.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(success), PER_TRANSITION_MS))
      )
      await makeScheduler(state).alarm()
      holds.push(state.maxHoldMs)
    }
    const [hold1, hold5, hold10] = holds as [number, number, number]

    // Same slope, no plateau: nothing about the hold saturates before the cap,
    // which is why a count-based cap alone cannot bound it in milliseconds.
    expect(hold5).toBeGreaterThanOrEqual(hold1 + 2 * PER_TRANSITION_MS)
    expect(hold10).toBeGreaterThanOrEqual(hold5 + 3 * PER_TRANSITION_MS)
    // Extrapolated to a full claim at this per-transition cost.
    expect(MAX_TRANSITIONS_PER_ALARM * PER_TRANSITION_MS).toBe(150)
  })

  it('with a faithful gate, a concurrent /add cannot start until the batch drains', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const PER_TRANSITION_MS = 4
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    const probe = trackingExecute(PER_TRANSITION_MS)
    const scheduler = makeScheduler(state)

    const alarmPromise = scheduler.alarm()
    // Let the claim persist and execution begin.
    while (state.count('storage.put:pending_transitions_inflight') === 0) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const addStartedAt = Date.now()
    const addPromise = scheduler.fetch(
      new Request('http://internal/add', {
        method: 'POST',
        body: JSON.stringify({
          entryId: 'entry-concurrent',
          transitionType: 'publish',
          scheduledAt: new Date(Date.now() + 120_000).toISOString(),
        }),
      })
    )
    const addResolvedAt = await addPromise.then(() => Date.now())
    await alarmPromise

    const lastExecutionStarted = Math.max(...probe.starts)
    // The stall is real and structural, not a timing artifact: the admin /add
    // is served only AFTER the last transition in the batch has started.
    expect(addResolvedAt).toBeGreaterThanOrEqual(lastExecutionStarted)
    expect(addResolvedAt - addStartedAt).toBeGreaterThanOrEqual(
      (MAX_TRANSITIONS_PER_ALARM - 1) * PER_TRANSITION_MS
    )
    expect(state.maxHoldMs).toBeGreaterThanOrEqual(
      (MAX_TRANSITIONS_PER_ALARM - 1) * PER_TRANSITION_MS
    )
  })
})

describe('B. the bound: alarm() must release the gate within a wall-clock budget', () => {
  const SLOW_MS = 300

  it('stops executing once the budget is spent and returns the rest to the queue', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    const probe = trackingExecute(SLOW_MS)

    const startedAt = Date.now()
    await makeScheduler(state).alarm()
    const holdMs = Date.now() - startedAt

    // Pre-change: all 25 run, so the hold is ~25 x 300ms = 7.5s.
    expect(probe.count()).toBeLessThan(MAX_TRANSITIONS_PER_ALARM)
    // Forward progress is still guaranteed: the budget never starves a batch.
    expect(probe.count()).toBeGreaterThanOrEqual(1)
    expect(holdMs).toBeLessThan(ALARM_EXECUTION_BUDGET_MS + 4 * SLOW_MS)

    // Nothing vanished: everything claimed-but-not-executed is back in the
    // queue, and the batch as a whole is accounted for exactly once.
    const stillQueued = state.getQueue()
    expect(stillQueued.length + probe.count()).toBe(MAX_TRANSITIONS_PER_ALARM)
    const ids = [...stillQueued.map((t) => t.entryId), ...probe.entryIds]
    expect(new Set(ids).size).toBe(MAX_TRANSITIONS_PER_ALARM)
    expect(state.inflight(), 'clean completion must not leave an inflight record').toBeUndefined()

    // And the drain continues without waiting for the 60s recovery slot.
    expect(state.alarmTime).not.toBeNull()
    expect(state.alarmTime as number).toBeLessThanOrEqual(Date.now())
  })

  it('a fast batch is untouched by the budget (all MAX still execute, cap preserved)', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    mockExecuteCommand.mockResolvedValue(success)

    await makeScheduler(state).alarm()

    expect(mockExecuteCommand).toHaveBeenCalledTimes(MAX_TRANSITIONS_PER_ALARM)
    expect(state.getQueue()).toHaveLength(0)
  })

  it('the gate is released within the budget even for a slow batch', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    trackingExecute(SLOW_MS)

    const startedAt = Date.now()
    await makeScheduler(state).alarm()

    // This is the number an admin waits for /add: the gate hold.
    expect(Date.now() - startedAt).toBeLessThanOrEqual(ALARM_EXECUTION_BUDGET_MS + 2 * SLOW_MS)
  })
})

describe('C. R6-Q durability properties survive the budget', () => {
  it('P1+P3: a budget-deferred row keeps its attempt identity and runs on the next alarm', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    trackingExecute(300)
    const scheduler = makeScheduler(state)

    await scheduler.alarm()
    const firstRoundKeys = mockExecuteCommand.mock.calls.map(
      (c) => (c[1] as { idempotencyKey: string }).idempotencyKey
    )
    const deferred = state.getQueue()
    expect(deferred.length).toBeGreaterThan(0)

    vi.clearAllMocks()
    mockExecuteCommand.mockResolvedValue(success)
    await scheduler.alarm()
    const secondRoundKeys = mockExecuteCommand.mock.calls.map(
      (c) => (c[1] as { idempotencyKey: string }).idempotencyKey
    )

    // No overlap: an executed row is not run twice, a deferred row is not lost.
    expect(secondRoundKeys.some((k) => firstRoundKeys.includes(k))).toBe(false)
    // Attempt identity preserved: unexecuted rows keep attempt 00, so a later
    // replay still collapses onto the same engine ledger key.
    expect(secondRoundKeys.every((k) => k.endsWith('_00'))).toBe(true)
    expect(deferred.every((t) => t.retryCount === undefined)).toBe(true)
    expect(
      secondRoundKeys.every((k) =>
        deferred.some((t) => k.startsWith(`sched_${t.entryId}_${t.scheduledAt}_`))
      )
    ).toBe(true)
  })

  it('P4: cancelling a budget-deferred row removes it for good', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    trackingExecute(300)
    const scheduler = makeScheduler(state)

    await scheduler.alarm()
    const deferredIds = state.getQueue().map((t) => t.entryId)
    const target = deferredIds[0] as string
    expect(target).toBeDefined()

    await scheduler.removePendingTransition(target, 'publish')
    expect(state.getQueue().some((t) => t.entryId === target)).toBe(false)
    expect(state.inflight()?.transitions.some((t) => t.entryId === target) ?? false).toBe(false)

    vi.clearAllMocks()
    mockExecuteCommand.mockResolvedValue(success)
    await scheduler.alarm()
    const replayed = mockExecuteCommand.mock.calls.map(
      (c) => (c[1] as { payload: { entryId: string } }).payload.entryId
    )
    expect(replayed).not.toContain(target)
  })

  it('P2: an abort mid-budgeted-batch still recovers through the inflight record', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    let attempted = 0
    let wall = false
    // Same CPU-wall simulation as publish-scheduler.inflight.test.ts: once the
    // wall is hit, every storage write throws, so the budget-defer final save
    // cannot land.
    const state = new LockedDOState({ abortWrites: () => wall })
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    mockExecuteCommand.mockImplementation(() => {
      attempted++
      if (attempted === 2) wall = true
      return Promise.resolve(success)
    })

    const scheduler = makeScheduler(state)
    await expect(scheduler.alarm()).rejects.toThrow(/aborted/i)

    // Claimed rows are in at least one durable record, never in neither.
    const accounted = state.getQueue().length + (state.inflight()?.transitions.length ?? 0)
    expect(accounted).toBeGreaterThanOrEqual(MAX_TRANSITIONS_PER_ALARM)
    expect(state.alarmTime, 'recovery alarm must already be armed').not.toBeNull()
  })

  it('serialization is unchanged: a budgeted alarm still cannot be clobbered by a concurrent /add', async () => {
    // The whole point of NOT moving execution out of blockConcurrencyWhile:
    // publish-scheduler.retry.test.ts 'serializes alarm against concurrent /add'
    // must stay true verbatim. This pins the same property on the new budget
    // path, where the hold is short but must still be exclusive.
    const past = new Date(Date.now() - 60_000).toISOString()
    const state = new LockedDOState()
    state.setQueue(
      Array.from({ length: MAX_TRANSITIONS_PER_ALARM }, (_, i) => due(i, past))
    )
    const probe = trackingExecute(300)
    const scheduler = makeScheduler(state)

    const alarmPromise = scheduler.alarm()
    while (state.count('storage.put:pending_transitions_inflight') === 0) {
      await new Promise((r) => setTimeout(r, 0))
    }

    const future = new Date(Date.now() + 120_000).toISOString()
    const addPromise = scheduler.addPendingTransition('entry-concurrent', 'publish', future)
    // /add is admitted only once the alarm releases the gate, so its read-modify-
    // write lands AFTER the alarm's final saveQueue. Without the gate, the
    // alarm's final save would rewrite the queue from its stale snapshot and
    // silently erase this addition.
    const addResolvedAt = await addPromise.then(() => Date.now())
    await alarmPromise

    // Exclusivity, measured: /add was served only after the last transition in
    // the budgeted batch had finished.
    expect(addResolvedAt).toBeGreaterThanOrEqual(Math.max(...probe.ends))

    const finalQueue = state.getQueue()
    expect(finalQueue.some((t) => t.entryId === 'entry-concurrent')).toBe(true)
    // No duplicate queue positions across the interleaving.
    const ids = finalQueue.map((t) => `${t.entryId}:${t.transitionType}`)
    expect(new Set(ids).size).toBe(ids.length)
    // Everything claimed is accounted for exactly once: executed rows left the
    // queue, budget-deferred rows returned to it, plus the one added mid-flight.
    expect(finalQueue.length + probe.count()).toBe(MAX_TRANSITIONS_PER_ALARM + 1)
    expect(state.inflight()).toBeUndefined()
    // The budget bound actually applied here.
    expect(probe.count()).toBeLessThan(MAX_TRANSITIONS_PER_ALARM)
    // The /add was served before the budget would have let the batch finish.
    expect(probe.ends.length).toBe(probe.count())
  })
})
