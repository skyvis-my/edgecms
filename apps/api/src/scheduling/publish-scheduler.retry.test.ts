/**
 * Regression tests: PublishScheduler alarm must not lose failed transitions.
 *
 * - A transient executeCommand failure re-queues the transition with backoff
 *   (retryCount + nextRetryAt) instead of dropping it via saveQueue.
 * - The alarm is re-armed at now + backoff delay.
 * - After backoff elapses the retry executes and clears the queue.
 * - Retries are bounded (exhaustion drops with an explicit error log).
 * - Read-modify-write runs inside blockConcurrencyWhile so a concurrent /add
 *   cannot be clobbered by the alarm's queue snapshot.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { type PendingTransition, PublishScheduler } from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))

vi.mock('@/cache/kv.service', () => ({
  kvService: {
    incrementVersion: vi.fn().mockResolvedValue(1),
  },
}))

/** Mock DO state with a real serialization lock for blockConcurrencyWhile. */
class MockState {
  private storageMap = new Map<string, unknown>()
  private alarmTime: number | null = null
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
    setAlarm: vi.fn(async (time: number) => {
      this.alarmTime = time
    }),
    getAlarm: vi.fn(async () => this.alarmTime),
  } as unknown as DurableObjectState['storage']

  getAlarmTime(): number | null {
    return this.alarmTime
  }

  getQueue(): PendingTransition[] {
    return (this.storageMap.get('pending_transitions') as PendingTransition[]) ?? []
  }

  setQueue(queue: PendingTransition[]): void {
    this.storageMap.set('pending_transitions', queue)
  }
}

const successResult = {
  commandId: 'cmd-1',
  type: 'publishNow',
  status: 'success',
  executedAt: new Date().toISOString(),
}

describe('PublishScheduler failed-transition requeue', () => {
  let state: MockState
  let scheduler: PublishScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    state = new MockState()
    scheduler = new PublishScheduler(
      state as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
  })

  it('re-queues a failed transition with backoff instead of dropping it', async () => {
    mockExecuteCommand.mockRejectedValueOnce(new Error('transient D1 failure'))
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)

    const before = Date.now()
    await scheduler.alarm()

    const queue = state.getQueue()
    expect(queue).toHaveLength(1)
    expect(queue[0]?.entryId).toBe('entry-1')
    expect(queue[0]?.retryCount).toBe(1)
    expect(queue[0]?.nextRetryAt).toBeDefined()
    const retryAt = new Date(queue[0]?.nextRetryAt as string).getTime()
    expect(retryAt).toBeGreaterThanOrEqual(before + 30_000)
    // Alarm re-armed for the backoff, not deleted.
    expect(state.getAlarmTime()).toBe(retryAt)
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
  })

  it('does not retry before the backoff gate elapses', async () => {
    mockExecuteCommand.mockRejectedValueOnce(new Error('transient'))
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)
    await scheduler.alarm()

    // Immediately fire the alarm again: backoff gate must hold.
    await scheduler.alarm()
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    expect(state.getQueue()).toHaveLength(1)
  })

  it('executes the retry once the backoff elapses and clears the queue', async () => {
    mockExecuteCommand
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(successResult)
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)
    await scheduler.alarm()

    // Simulate backoff elapsed.
    const queue = state.getQueue()
    state.setQueue(
      queue.map((t) => ({ ...t, nextRetryAt: new Date(Date.now() - 1000).toISOString() }))
    )
    await scheduler.alarm()

    expect(mockExecuteCommand).toHaveBeenCalledTimes(2)
    expect(state.getQueue()).toHaveLength(0)
    expect(state.getAlarmTime()).toBeNull()
  })

  it('bounds retries: exhausted transitions are dropped, not looped forever', async () => {
    mockExecuteCommand.mockRejectedValue(new Error('permanent failure'))
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    state.setQueue([
      {
        entryId: 'entry-1',
        transitionType: 'publish',
        scheduledAt: pastTime,
        retryCount: 9, // next failure is attempt 10 = TRANSITION_MAX_RETRIES
      },
    ])

    await scheduler.alarm()

    expect(state.getQueue()).toHaveLength(0)
    expect(state.getAlarmTime()).toBeNull()
  })

  it('serializes alarm against concurrent /add (no clobbered additions)', async () => {
    let resolveExecution: ((value: unknown) => void) | undefined
    mockExecuteCommand.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExecution = resolve
        })
    )
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)

    // Start the alarm; it blocks inside executeTransition holding the lock.
    const alarmPromise = scheduler.alarm()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)

    // Concurrent /add must queue behind the alarm's read-modify-write.
    const futureTime = new Date(Date.now() + 120_000).toISOString()
    const addPromise = scheduler.addPendingTransition('entry-2', 'publish', futureTime)

    // Fail the first transition so it is re-queued, then let everything settle.
    ;(resolveExecution as unknown as (value: unknown) => void)(
      Promise.reject(new Error('transient'))
    )
    await Promise.all([alarmPromise, addPromise])

    const queue = state.getQueue()
    expect(queue.map((t) => t.entryId).sort()).toEqual(['entry-1', 'entry-2'])
    expect(queue.find((t) => t.entryId === 'entry-1')?.retryCount).toBe(1)
    expect(state.blockConcurrencyWhile).toHaveBeenCalled()
  })
})