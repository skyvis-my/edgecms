/**
 * Regression tests: PublishScheduler must validate scheduledAt.
 *
 * A NaN scheduledAt previously propagated into the alarm computation and
 * silenced the whole partition (Math.min(earliest, NaN) = NaN → no alarm).
 * /add must reject invalid input, and pre-existing poisoned queue rows must
 * be dropped with an explicit log instead of wedging the alarm chain.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { type PendingTransition, PublishScheduler, parseScheduledAtMs } from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({
  executeCommand: mockExecuteCommand,
}))

vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn().mockResolvedValue(1) },
}))

const mockLoggerError = vi.fn()
vi.mock('@/observability/logger', () => ({
  logger: { error: mockLoggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

class MockState {
  private storageMap = new Map<string, unknown>()
  private alarmTime: number | null = null

  blockConcurrencyWhile = vi.fn(async <T>(callback: () => Promise<T>): Promise<T> => callback())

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

function addRequest(body: unknown): Request {
  return new Request('http://internal/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('parseScheduledAtMs', () => {
  it('accepts valid ISO timestamps', () => {
    expect(parseScheduledAtMs('2026-12-01T00:00:00.000Z')).toBe(
      Date.parse('2026-12-01T00:00:00.000Z')
    )
  })

  it('rejects NaN-producing and overflow values', () => {
    expect(parseScheduledAtMs('not-a-date')).toBeNull()
    expect(parseScheduledAtMs('NaN')).toBeNull()
    expect(parseScheduledAtMs('')).toBeNull()
    expect(parseScheduledAtMs(undefined)).toBeNull()
    expect(parseScheduledAtMs(12345)).toBeNull()
    // Year overflow beyond the ECMAScript Date range → NaN.
    expect(parseScheduledAtMs('+275761-01-01T00:00:00.000Z')).toBeNull()
  })
})

describe('PublishScheduler /add validation', () => {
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

  it('rejects NaN/unparseable scheduledAt with 400 and does not enqueue', async () => {
    const response = await scheduler.fetch(
      addRequest({ entryId: 'e1', transitionType: 'publish', scheduledAt: 'not-a-date' })
    )
    expect(response.status).toBe(400)
    expect(state.getQueue()).toHaveLength(0)
    expect(state.getAlarmTime()).toBeNull()
  })

  it('rejects missing entryId and invalid transitionType with 400', async () => {
    const noEntry = await scheduler.fetch(
      addRequest({ transitionType: 'publish', scheduledAt: '2026-12-01T00:00:00.000Z' })
    )
    expect(noEntry.status).toBe(400)
    const badType = await scheduler.fetch(
      addRequest({ entryId: 'e1', transitionType: 'explode', scheduledAt: '2026-12-01T00:00:00.000Z' })
    )
    expect(badType.status).toBe(400)
    expect(state.getQueue()).toHaveLength(0)
  })

  it('rejects malformed JSON bodies with 400', async () => {
    const response = await scheduler.fetch(
      new Request('http://internal/add', { method: 'POST', body: '{oops' })
    )
    expect(response.status).toBe(400)
  })

  it('accepts a valid transition and arms the alarm', async () => {
    const scheduledAt = new Date(Date.now() + 60_000).toISOString()
    const response = await scheduler.fetch(
      addRequest({ entryId: 'e1', transitionType: 'publish', scheduledAt })
    )
    expect(response.status).toBe(200)
    expect(state.getQueue()).toHaveLength(1)
    expect(state.getAlarmTime()).toBe(Date.parse(scheduledAt))
  })

  it('addPendingTransition refuses invalid scheduledAt from direct callers', async () => {
    await scheduler.addPendingTransition('e1', 'publish', 'garbage')
    expect(state.getQueue()).toHaveLength(0)
    expect(mockLoggerError).toHaveBeenCalledWith(
      'scheduler_add_invalid_scheduled_at',
      expect.objectContaining({ entryId: 'e1' })
    )
  })
})

describe('PublishScheduler poisoned-queue resilience', () => {
  let state: MockState
  let scheduler: PublishScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    state = new MockState()
    scheduler = new PublishScheduler(
      state as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
    mockExecuteCommand.mockResolvedValue({
      commandId: 'cmd-1',
      type: 'publishNow',
      status: 'success',
      executedAt: new Date().toISOString(),
    })
  })

  it('a NaN transition does not silence the alarm for valid transitions', async () => {
    const validDue = new Date(Date.now() - 1000).toISOString()
    state.setQueue([
      { entryId: 'poison', transitionType: 'publish', scheduledAt: 'not-a-date' },
      { entryId: 'valid', transitionType: 'publish', scheduledAt: validDue },
    ])

    await scheduler.alarm()

    // Valid transition executed; poisoned row dropped with an explicit log.
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    expect(state.getQueue()).toHaveLength(0)
    expect(mockLoggerError).toHaveBeenCalledWith(
      'scheduler_transition_invalid_dropped',
      expect.objectContaining({ entryId: 'poison' })
    )
  })

  it('alarm computation skips NaN rows when arming for future transitions', async () => {
    const future = new Date(Date.now() + 120_000).toISOString()
    state.setQueue([
      { entryId: 'poison', transitionType: 'publish', scheduledAt: 'not-a-date' },
      { entryId: 'valid', transitionType: 'publish', scheduledAt: future },
    ])

    // Re-arm via a remove of a nonexistent entry (exercises scheduleNextAlarm).
    await scheduler.removePendingTransition('ghost', 'publish')

    expect(state.getAlarmTime()).toBe(Date.parse(future))
    expect(mockLoggerError).toHaveBeenCalledWith(
      'scheduler_alarm_invalid_transition',
      expect.objectContaining({ entryId: 'poison' })
    )
  })
})