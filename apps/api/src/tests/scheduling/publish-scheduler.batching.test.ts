/**
 * Regression tests: PublishScheduler DO bounded batches + 128KB storage chunking.
 *
 * Defect D1 (publish-scheduler.do.ts:265/:297/:232): the alarm loop was unbounded and the
 * shrunk queue was only persisted AFTER every executeTransition call. A mass-due partition
 * therefore blows the 30s DO CPU wall, the invocation is aborted before saveQueue runs, the
 * queue never shrinks and the same alarm re-fires forever.
 *
 * Defect D2 (publish-scheduler.do.ts:34/:90, callers :189 and :297): the whole pending array
 * lives in ONE storage value. Cloudflare caps a DO storage value at 128KB, so past roughly 850
 * transitions the put throws in /add and in the alarm path, wedging the partition.
 *
 * Defect D3: cancel/migration must still see entries once state is chunked.
 *
 * Harness note: this uses a Durable Object test harness mock (not a real `miniflare`/wrangler
 * DO), whose `storage.put` throws on any value larger than 128KB exactly like the platform
 * does. Everything else is exercised through the DO's public API (`addPendingTransition`,
 * `removePendingTransition`, `alarm`, `fetch`).
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { type PendingTransition, PublishScheduler } from '../../scheduling/publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))
vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn().mockResolvedValue(1) },
}))
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

/** Cloudflare Durable Object storage: max serialized value size per key is 128KB. */
const DO_MAX_VALUE_BYTES = 128 * 1024
const encoder = new TextEncoder()
const byteLen = (value: unknown) => encoder.encode(JSON.stringify(value) ?? '').length

/** Documented per-invocation bound the fix must introduce. */
const MAX_TRANSITIONS_PER_ALARM = 25

type MockOptions = {
  /**
   * Simulate the 30s CPU wall: once this many transitions have been attempted in the current
   * invocation, every further storage write fails, as if the invocation were aborted.
   */
  abortWritesAfterExecutions?: () => boolean
}

class MockDOState {
  storageMap = new Map<string, unknown>()
  alarmTime: number | null = null
  putCount = 0

  private opts: MockOptions

  blockConcurrencyWhile = vi.fn(async <T>(callback: () => Promise<T>): Promise<T> => callback())

  storage: DurableObjectState['storage']

  constructor(opts: MockOptions = {}) {
    this.opts = opts
    this.storage = {
      get: vi.fn(async (key: string) => this.storageMap.get(key)),
      put: vi.fn(async (key: string, value: unknown) => {
        this.putCount++
        if (this.opts.abortWritesAfterExecutions?.()) {
          throw new Error('invocation exceeded CPU budget - storage write aborted')
        }
        const size = byteLen(value)
        if (size > DO_MAX_VALUE_BYTES) {
          throw new Error(
            `Value for key "${key}" is too large. Maximum size is 128KB (got ${size} bytes).`
          )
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

  /** Legacy seed path: bypasses the platform size check, like data written long ago. */
  setQueue(queue: PendingTransition[]): void {
    this.storageMap.set('pending_transitions', queue)
  }

  /** Every stored record, as the platform would see it. */
  records(): Array<[string, unknown]> {
    return [...this.storageMap.entries()]
  }

  /** Every transition visible in DO storage across all records. */
  allStoredTransitions(): PendingTransition[] {
    const out: PendingTransition[] = []
    for (const [, value] of this.storageMap) {
      if (Array.isArray(value) && value.every((v) => v && typeof v === 'object' && 'entryId' in v)) {
        out.push(...(value as PendingTransition[]))
      }
    }
    return out
  }
}

function transition(index: number, scheduledAt: string): PendingTransition {
  return {
    entryId: `entry-${String(index).padStart(5, '0')}`,
    transitionType: 'publish',
    scheduledAt,
    collectionSlug: 'posts',
    locales: ['en', 'zh-CN', 'ja'],
    tenantScope: 'tenant-acme-corp',
  }
}

async function queueViaHttp(scheduler: PublishScheduler): Promise<PendingTransition[]> {
  const response = await scheduler.fetch(new Request('http://internal/queue', { method: 'GET' }))
  const body = (await response.json()) as { queue: PendingTransition[] }
  return body.queue
}

describe('PublishScheduler oversized queue (128KB DO value limit)', () => {
  let state: MockDOState
  let scheduler: PublishScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    state = new MockDOState()
    scheduler = new PublishScheduler(
      state as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
    mockExecuteCommand.mockResolvedValue({ commandId: 'c', status: 'success' })
  })

  it('bulk scheduling past the 128KB DO value limit persists instead of throwing', async () => {
    // ~200 bytes per transition x 900 => >128KB in a single record.
    const base = Date.now() + 60_000
    for (let i = 0; i < 900; i++) {
      const scheduledAt = new Date(base + i * 1000).toISOString()
      await expect(
        scheduler.addPendingTransition(
          `entry-${i}`,
          'publish',
          scheduledAt,
          { collectionSlug: 'posts', locales: ['en', 'zh-CN', 'ja'], tenantScope: 'tenant-acme-corp' }
        )
      ).resolves.toBeUndefined()
    }

    for (const [key, value] of state.records()) {
      expect(byteLen(value), `record ${key} exceeds the 128KB DO limit`).toBeLessThanOrEqual(
        DO_MAX_VALUE_BYTES
      )
    }
    expect(await queueViaHttp(scheduler)).toHaveLength(900)
  })

  it('alarm persists a shrunk oversized queue without exceeding the value limit', async () => {
    const now = Date.now()
    const future = new Date(now + 3_600_000).toISOString()
    const past = new Date(now - 60_000).toISOString()
    // Seed oversized via the legacy single-record shape so the /add path is not the thing under test.
    state.setQueue([
      transition(0, past),
      ...Array.from({ length: 900 }, (_, i) => transition(i + 1, future)),
    ])

    await expect(scheduler.alarm()).resolves.toBeUndefined()

    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    for (const [key, value] of state.records()) {
      expect(byteLen(value), `record ${key} exceeds the 128KB DO limit`).toBeLessThanOrEqual(
        DO_MAX_VALUE_BYTES
      )
    }
    const queue = await queueViaHttp(scheduler)
    expect(queue).toHaveLength(900)
    expect(queue.find((t) => t.entryId === 'entry-00000')).toBeUndefined()
  })
})

describe('PublishScheduler bounded alarm batches', () => {
  let state: MockDOState
  let scheduler: PublishScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    state = new MockDOState()
    scheduler = new PublishScheduler(
      state as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
    mockExecuteCommand.mockResolvedValue({ commandId: 'c', status: 'success' })
  })

  it('alarm handles at most MAX_TRANSITIONS_PER_ALARM due transitions per invocation and re-arms', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const due = Array.from({ length: 100 }, (_, i) => transition(i, past))
    state.setQueue(due)

    await scheduler.alarm()

    expect(mockExecuteCommand).toHaveBeenCalledTimes(MAX_TRANSITIONS_PER_ALARM)
    // The un-handled due tail must survive this invocation, durably.
    expect(state.allStoredTransitions()).toHaveLength(100 - MAX_TRANSITIONS_PER_ALARM)
    // ...and a fresh alarm must be armed so the next batch runs.
    expect(state.alarmTime).not.toBeNull()
    expect(state.alarmTime as number).toBeLessThanOrEqual(Date.now())

    // Second invocation continues draining instead of looping forever.
    await scheduler.alarm()
    expect(mockExecuteCommand).toHaveBeenCalledTimes(MAX_TRANSITIONS_PER_ALARM * 2)
    expect(state.allStoredTransitions()).toHaveLength(100 - MAX_TRANSITIONS_PER_ALARM * 2)
  })

  it('alarm removes the claimed batch from the pending records before executing', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const due = Array.from({ length: 60 }, (_, i) => transition(i, past))
    state.setQueue(due)

    const executed: string[] = []
    // `as` keeps the union type: the assignments below happen inside the
    // executeCommand callback, which TypeScript's control-flow analysis cannot
    // see, so a plain `= null` initializer narrows these to `null`.
    let pendingDuringFirstExecution = null as number | null
    let firstEntryStillPendingDuringExecution = null as boolean | null
    mockExecuteCommand.mockImplementation((_ctx: unknown, command: { payload: { entryId: string } }) => {
      executed.push(command.payload.entryId)
      if (executed.length === 1) {
        const raw = state.storageMap.get('pending_transitions') as PendingTransition[] | undefined
        pendingDuringFirstExecution = raw?.length ?? 0
        firstEntryStillPendingDuringExecution = (raw ?? []).some(
          (t) => t.entryId === command.payload.entryId
        )
      }
      return Promise.resolve({ commandId: 'c', status: 'success' })
    })

    await scheduler.alarm()

    expect(executed).toHaveLength(MAX_TRANSITIONS_PER_ALARM)
    expect(firstEntryStillPendingDuringExecution).toBe(false)
    expect(pendingDuringFirstExecution as number).toBeLessThan(60)
    // Nothing is lost to the batch cap: handled + still-queued === seeded.
    expect(state.allStoredTransitions().length + executed.length).toBe(60)
  })

  it('an aborted invocation leaves durable progress and resumes on the next alarm', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const due = Array.from({ length: 60 }, (_, i) => transition(i, past))
    state.setQueue(due)

    let executed = 0
    const abortState = new MockDOState({ abortWritesAfterExecutions: () => executed >= 5 })
    abortState.setQueue(due)
    const abortingScheduler = new PublishScheduler(
      abortState as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
    mockExecuteCommand.mockImplementation(() => {
      executed++
      // First 5 succeed, then the invocation hits the CPU wall mid-batch.
      if (executed > 5) throw new Error('invocation aborted')
      return Promise.resolve({ commandId: 'c', status: 'success' })
    })

    // The wall kills the invocation part-way through the batch.
    await expect(abortingScheduler.alarm()).rejects.toThrow(/aborted/i)

    const stillQueued = abortState.allStoredTransitions()
    expect(stillQueued.length).toBeLessThan(60) // progress was persisted, not held in memory
    expect(stillQueued.length + executed).toBeGreaterThanOrEqual(60) // nothing vanished un-executed
    // The same transition must not be queued twice across records.
    const ids = stillQueued.map((t) => `${t.entryId}:${t.transitionType}`)
    expect(new Set(ids).size).toBe(ids.length)

    // A later invocation (writes healthy again) keeps draining the same queue.
    const recovered = new MockDOState()
    for (const [k, v] of abortState.records()) recovered.storageMap.set(k, v)
    const recoveryScheduler = new PublishScheduler(
      recovered as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
    const callsBeforeRecovery = mockExecuteCommand.mock.calls.length
    mockExecuteCommand.mockResolvedValue({ commandId: 'c', status: 'success' })

    await recoveryScheduler.alarm()

    expect(mockExecuteCommand.mock.calls.length - callsBeforeRecovery).toBe(
      MAX_TRANSITIONS_PER_ALARM
    )
  })
})

describe('PublishScheduler chunked cancel and legacy state', () => {
  let state: MockDOState
  let scheduler: PublishScheduler

  beforeEach(() => {
    vi.clearAllMocks()
    state = new MockDOState()
    scheduler = new PublishScheduler(
      state as unknown as DurableObjectState,
      { DB: {}, CACHE: {} } as unknown as Env
    )
    mockExecuteCommand.mockResolvedValue({ commandId: 'c', status: 'success' })
  })

  it('removePendingTransition cancels an entry stored outside shard 0', async () => {
    const base = Date.now() + 60_000
    const queue = Array.from({ length: 900 }, (_, i) =>
      transition(i, new Date(base + i * 1000).toISOString())
    )
    // Legacy single-record seed of an oversized queue: the layout must tolerate it either way.
    state.storageMap.set('pending_transitions', queue)

    const target = queue[queue.length - 1] as PendingTransition
    await scheduler.removePendingTransition(target.entryId, target.transitionType)

    const remaining = await queueViaHttp(scheduler)
    expect(remaining).toHaveLength(899)
    expect(remaining.some((t) => t.entryId === target.entryId)).toBe(false)
    expect(state.allStoredTransitions().some((t) => t.entryId === target.entryId)).toBe(false)
  })

  it('a legacy single-record queue is still readable and drainable after chunking', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    state.storageMap.set('pending_transitions', [
      transition(1, past),
      transition(2, past),
      transition(3, new Date(Date.now() + 600_000).toISOString()),
    ])

    expect(await queueViaHttp(scheduler)).toHaveLength(3)
    await scheduler.alarm()

    expect(mockExecuteCommand).toHaveBeenCalledTimes(2)
    const remaining = await queueViaHttp(scheduler)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.entryId).toBe('entry-00003')
  })
})
