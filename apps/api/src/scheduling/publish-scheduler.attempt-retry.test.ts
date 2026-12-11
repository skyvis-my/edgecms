/**
 * c4-ITEM1 (HIGH) — the DO's bounded retry policy must actually apply to
 * command-level failures, and a re-queued attempt must really execute.
 *
 * Two independent halves, both pinned here:
 * 1. `executeCommand` returns `{status:'failed'}` for command-level failures
 *    instead of throwing, so a discarded return value means the alarm loop's
 *    `catch` never fires and TRANSITION_MAX_RETRIES/transitionBackoffMs are
 *    dead for the failure they exist for (the transition simply vanishes).
 * 2. The idempotency key omitted the attempt number, so even a genuine throw
 *    that re-queued hit the ledger and short-circuited (cached 'failed' /
 *    CONCURRENT_REQUEST) without executing.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { PublishScheduler } from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))

const mockIncrementVersion = vi.fn().mockResolvedValue(1)
vi.mock('@/cache/kv.service', () => ({
  kvService: {
    incrementVersion: (...args: unknown[]) => mockIncrementVersion(...args),
  },
}))

const mockLoggerError = vi.fn()
vi.mock('@/observability/logger', () => ({
  logger: {
    error: mockLoggerError,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}))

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

  getQueue(): Array<Record<string, unknown>> {
    return (this.storageMap.get('pending_transitions') as Array<Record<string, unknown>>) ?? []
  }

  setQueue(queue: Array<Record<string, unknown>>): void {
    this.storageMap.set('pending_transitions', queue)
  }
}

const failedResult = {
  commandId: 'cmd-fail',
  type: 'publishNow',
  status: 'failed',
  error: { code: 'TRANSIENT_D1', message: 'database busy' },
  executedAt: new Date().toISOString(),
}

const successResult = {
  commandId: 'cmd-ok',
  type: 'publishNow',
  status: 'success',
  executedAt: new Date().toISOString(),
}

function keysAttempted(): string[] {
  return mockExecuteCommand.mock.calls.map(
    (call) => (call[1] as { idempotencyKey: string }).idempotencyKey
  )
}

describe('PublishScheduler: command-level failure re-queue (c4 item 1)', () => {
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

  it('re-queues a transition whose command result is status:failed instead of losing it', async () => {
    mockExecuteCommand.mockResolvedValueOnce(failedResult)
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)

    await scheduler.alarm()

    const queue = state.getQueue()
    // Before the fix the result was discarded, no throw happened, and the
    // transition left the queue with zero retries attempted.
    expect(queue).toHaveLength(1)
    expect(queue[0]?.entryId).toBe('entry-1')
    expect(queue[0]?.retryCount).toBe(1)
    expect(typeof queue[0]?.nextRetryAt).toBe('string')
    expect(state.getAlarmTime()).not.toBeNull()
    // A failed transition must not bump the cache version it never achieved.
    expect(mockLoggerError).toHaveBeenCalledWith(
      'scheduler_transition_failed',
      expect.objectContaining({ entryId: 'entry-1', retryCount: 1 })
    )
  })

  it('re-executes the re-queued attempt under a DIFFERENT idempotency key', async () => {
    mockExecuteCommand
      .mockResolvedValueOnce(failedResult)
      .mockResolvedValueOnce(successResult)
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)

    await scheduler.alarm()
    expect(keysAttempted()).toHaveLength(1)

    // Rewind the backoff gate so the retry is due on the next alarm.
    state.setQueue(
      state.getQueue().map((t) => ({
        ...t,
        nextRetryAt: new Date(Date.now() - 1000).toISOString(),
      }))
    )
    await scheduler.alarm()

    const keys = keysAttempted()
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(/^sched_entry-1_/)
    expect(keys[1]).toMatch(/^sched_entry-1_/)
    // Same entry + same scheduledAt + same type: only the attempt number can
    // distinguish them, and it must (else the ledger short-circuits the retry).
    expect(keys[1]).not.toBe(keys[0])

    // The retry landed, so the transition left the queue.
    expect(state.getQueue()).toHaveLength(0)
  })

  it('drops the transition once retries are exhausted and stops looping', async () => {
    mockExecuteCommand.mockResolvedValue(failedResult)
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    // retryCount 9 means the next failure is attempt 10 === TRANSITION_MAX_RETRIES
    state.setQueue([
      {
        entryId: 'entry-1',
        transitionType: 'publish',
        scheduledAt: pastTime,
        retryCount: 9,
      },
    ])

    await scheduler.alarm()

    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    expect(state.getQueue()).toHaveLength(0)
    expect(state.getAlarmTime()).toBeNull()
    expect(mockLoggerError).toHaveBeenCalledWith(
      'scheduler_transition_exhausted',
      expect.objectContaining({ entryId: 'entry-1', retryCount: 10 })
    )
  })

  it('does not requeue when the post-success KV version bump fails (P3-8)', async () => {
    mockExecuteCommand.mockResolvedValue(successResult)
    mockIncrementVersion.mockRejectedValueOnce(new Error('kv unavailable'))
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime, {
      collectionSlug: 'articles',
    })

    await scheduler.alarm()

    // The command committed; the failed bump is logged, not retried.
    expect(state.getQueue()).toHaveLength(0)
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
  })

  it('executes scopeless transitions under the global tenant scope (P2-6)', async () => {
    mockExecuteCommand.mockResolvedValue(successResult)
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('entry-1', 'publish', pastTime)

    await scheduler.alarm()

    const ctx = mockExecuteCommand.mock.calls[0]?.[0] as { tenantScope?: string }
    expect(ctx.tenantScope).toBe('global')
    expect(state.getQueue()).toHaveLength(0)
  })
})
