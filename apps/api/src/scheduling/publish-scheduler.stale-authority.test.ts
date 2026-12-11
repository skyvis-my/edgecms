/**
 * Regression tests: the SCHEDULE ROW is authoritative at execution time.
 *
 * Defect 1 (HIGH): `alarm()` claims (persists out of the queue) its whole
 * batch BEFORE executing it inside `blockConcurrencyWhile`. A cancel that
 * lands mid-batch therefore cannot remove the claimed row — its /remove
 * queues behind the gate, finds the row in neither the queue nor the inflight
 * record, and the entry update it commits (scheduled -> draft, publishAt
 * nulled) is invisible to the still-running loop. `draft -> published` is a
 * VALID lifecycle transition (lifecycle.service.ts:20), so the in-flight
 * `executeTransition` published the cancelled entry anyway.
 *
 * Defect 2 (HIGH): a detached `/add` (waitUntil) can land AFTER a successful
 * cancel has already marked the intent `done`. The sweeper's claim predicate
 * only selects `pending|cancelled`, so the phantom arm was never revisited —
 * the entry published days later with no reconciliation path.
 *
 * One root cause closes both: before calling `executeCommand`, `executeTransition`
 * must re-read the entry from D1 and ABORT a transition the row no longer
 * authorizes (publish: status still 'scheduled' AND publishAt still equal to
 * the transition's scheduledAt; unpublish: status still 'published' AND
 * unpublishAt still equal). The abort is terminal: it does not count against
 * the retry budget, does not requeue, and is logged + metered.
 *
 * Fail-open contract (pinned here too): an unreadable DB or a MISSING entry
 * row must NOT abort — that is the pre-existing behavior the command engine
 * and the sweeper already handle (retry / missing-entry teardown), and every
 * existing DO test runs with a null-object DB.
 *
 * Equality is checked as EPOCH-MILLIS (both sides are ISO strings but from
 * different writers — payload-verbatim vs new Date().toISOString()); a raw
 * string comparison would silently abort every publish whose stored format
 * differs (pinned by the cross-format positive control below).
 *
 * Harness notes: blockConcurrencyWhile is a REAL exclusive lock (same idiom
 * as publish-scheduler.retry.test.ts / publish-scheduler.alarm-hold.test.ts)
 * — a pass-through mock cannot observe the defect-1 interleaving at all.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'
import { getMetric, resetMetrics } from '@/observability/metrics'
import { type PendingTransition, PublishScheduler } from './publish-scheduler.do'

const mockExecuteCommand = vi.fn()
vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))
vi.mock('@/cache/kv.service', () => ({
  kvService: { incrementVersion: vi.fn(async () => 1) },
}))
const mockLoggerWarn = vi.fn()
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: mockLoggerWarn, info: vi.fn(), debug: vi.fn() },
}))

type EntryStoreRow = {
  status: string
  publishAt: string | null
  unpublishAt: string | null
}

/**
 * Minimal D1 stand-in for the entry authority read. drizzle-orm 0.45's D1
 * `.get()` with a field projection goes through `values()` ->
 * `stmt.bind(...params).raw()` and maps positionally, so `raw()` returns
 * arrays in select order [status, publishAt, unpublishAt]. `all()`/`first()`
 * are provided for implementations that take the object-row path.
 */
function entryBackedD1(store: Map<string, EntryStoreRow>): D1Database {
  const rowFor = (params: unknown[]): EntryStoreRow | undefined =>
    store.get(typeof params[0] === 'string' ? params[0] : '')
  return {
    prepare: () => ({
      bind: (...params: unknown[]) => ({
        raw: async () => {
          const row = rowFor(params)
          return row ? [[row.status, row.publishAt, row.unpublishAt]] : []
        },
        all: async () => {
          const row = rowFor(params)
          return { results: row ? [row] : [], success: true, meta: {} }
        },
        first: async () => rowFor(params) ?? null,
        run: async () => ({ success: true, meta: {} }),
      }),
    }),
    batch: async () => [],
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
  } as unknown as D1Database
}

/** Mock DO state with a REAL exclusive gate (publish-scheduler.retry.test.ts idiom). */
class LockedState {
  storageMap = new Map<string, unknown>()
  alarmTime: number | null = null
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

  setQueue(queue: PendingTransition[]): void {
    this.storageMap.set('pending_transitions', queue)
  }

  getQueue(): PendingTransition[] {
    return (this.storageMap.get('pending_transitions') as PendingTransition[]) ?? []
  }
}

const successResult = { commandId: 'cmd-ok', status: 'success' }

function publishTransition(entryId: string, scheduledAt: string): PendingTransition {
  return { entryId, transitionType: 'publish', scheduledAt, tenantScope: 'global' }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('PublishScheduler: schedule row is authoritative at execution time', () => {
  let store: Map<string, EntryStoreRow>
  let state: LockedState
  let scheduler: PublishScheduler
  let executedIds: string[]

  /** executeCommand stub that SIMULATES the engine's real side effect: a
   * publishNow on a draft/scheduled row flips it to published (valid per
   * lifecycle.service.ts:20). "Entry ends NOT published" is asserted on the
   * store, not on mock bookkeeping. */
  function simulatingEngine() {
    mockExecuteCommand.mockImplementation((_ctx: unknown, cmd: { type: string; payload: { entryId: string } }) => {
      executedIds.push(cmd.payload.entryId)
      const row = store.get(cmd.payload.entryId)
      if (row) {
        if (cmd.type === 'publishNow') {
          row.status = 'published'
          row.publishAt = null
        } else {
          row.status = 'draft'
          row.unpublishAt = null
        }
      }
      return Promise.resolve(successResult)
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetMetrics()
    executedIds = []
    store = new Map()
    state = new LockedState()
    scheduler = new PublishScheduler(state as unknown as DurableObjectState, {
      DB: entryBackedD1(store),
      CACHE: {},
    } as unknown as Env)
    simulatingEngine()
  })

  it('DEFECT 1: a cancel committed mid-batch still does not publish the entry (fork presence re-check)', async () => {
    const dueA = new Date(Date.now() - 120_000).toISOString()
    const dueB = new Date(Date.now() - 60_000).toISOString()
    store.set('entry-A', { status: 'scheduled', publishAt: dueA, unpublishAt: null })
    store.set('entry-B', { status: 'scheduled', publishAt: dueB, unpublishAt: null })
    state.setQueue([publishTransition('entry-A', dueA), publishTransition('entry-B', dueB)])

    // entry-A's execution hangs mid-batch. The fork DO has no MAIN-style
    // claim gate: /remove runs concurrently against storage, and the alarm's
    // per-item presence re-check (plus execution-time authority) is what
    // stops entry-B from firing after its cancel lands.
    // Releasing it applies the same store side effect the base stub would, so the
    // final "A published normally" assertion mirrors the real engine.
    let releaseA: ((value: unknown) => void) | undefined
    mockExecuteCommand.mockImplementationOnce(
      (_ctx: unknown, cmd: { type: string; payload: { entryId: string } }) => {
        executedIds.push(cmd.payload.entryId)
        return new Promise((resolve) => {
          releaseA = (value: unknown) => {
            const row = store.get(cmd.payload.entryId)
            if (row) {
              row.status = 'published'
              row.publishAt = null
            }
            resolve(value)
          }
        })
      }
    )

    const alarmPromise = scheduler.alarm()
    while (executedIds.length === 0) await settle()
    expect(executedIds).toEqual(['entry-A'])

    // The cancel commits its D1 update, then its /remove queues behind the gate.
    store.set('entry-B', { status: 'draft', publishAt: null, unpublishAt: null })
    let removeResolved = false
    const removePromise = scheduler
      .removePendingTransition('entry-B', 'publish')
      .then(() => {
        removeResolved = true
      })
    await settle()
    await settle()
    // Fork premise (pinned): no claim gate — /remove completes against
    // storage while the batch is mid-flight. Safety comes from the alarm's
    // per-item presence re-check, not from serialization.
    expect(removeResolved).toBe(true)

    releaseA?.(successResult)
    await alarmPromise
    await removePromise

    // The cancelled entry must NOT have been published: B never reached the engine.
    expect(executedIds).toEqual(['entry-A'])
    expect(store.get('entry-B')?.status).toBe('draft')
    // Terminal: not requeued, not retried, nothing left armed. The merge at
    // save must not resurrect B from the snapshot either.
    expect(state.getQueue()).toHaveLength(0)
    expect(state.alarmTime).toBeNull()
    // entry-A (still authorized) published normally.
    expect(store.get('entry-A')?.status).toBe('published')
  })

  it('retry attempt changes the idempotency key so a re-queued retry re-executes (ticket 39)', async () => {
    const due = new Date(Date.now() - 60_000).toISOString()
    store.set('retry1', { status: 'scheduled', publishAt: due, unpublishAt: null })
    state.setQueue([{ ...publishTransition('retry1', due), retryCount: 1 }])

    await scheduler.alarm()

    expect(executedIds).toEqual(['retry1'])
    const envelope = mockExecuteCommand.mock.calls[0]?.[1] as { idempotencyKey?: string }
    expect(envelope.idempotencyKey).toContain('_01')
  })

  it('DEFECT 2: a late /add that armed a cancelled schedule never publishes', async () => {
    const due = new Date(Date.now() - 60_000).toISOString()
    // Cancel already won: entry back to draft, timestamps cleared, intent done.
    store.set('e1', { status: 'draft', publishAt: null, unpublishAt: null })
    await scheduler.addPendingTransition('e1', 'publish', due, { tenantScope: 'global' })

    await scheduler.alarm()

    expect(mockExecuteCommand).not.toHaveBeenCalled()
    expect(store.get('e1')?.status).toBe('draft')
    expect(state.getQueue()).toHaveLength(0)
    expect(state.alarmTime).toBeNull()
    expect(getMetric('scheduler_transition_aborted_stale_total', { transition_type: 'publish' })).toBe(1)
  })

  it('a rescheduled publish (publishAt moved) aborts the stale arm without publishing', async () => {
    const stale = new Date(Date.now() - 60_000).toISOString()
    const fresh = new Date(Date.now() + 3_600_000).toISOString()
    store.set('e2', { status: 'scheduled', publishAt: fresh, unpublishAt: null })
    await scheduler.addPendingTransition('e2', 'publish', stale, { tenantScope: 'global' })

    await scheduler.alarm()

    // Publishing now would leak the future date; the fresh arm stays untouched.
    expect(mockExecuteCommand).not.toHaveBeenCalled()
    expect(store.get('e2')?.status).toBe('scheduled')
    expect(state.getQueue()).toHaveLength(0)
  })

  it('unpublish: aborts when the entry is not published or unpublishAt was cleared', async () => {
    const due = new Date(Date.now() - 60_000).toISOString()
    store.set('e3', { status: 'published', publishAt: null, unpublishAt: null })
    store.set('e4', { status: 'draft', publishAt: null, unpublishAt: due })
    state.setQueue([
      { entryId: 'e3', transitionType: 'unpublish', scheduledAt: due, tenantScope: 'global' },
      { entryId: 'e4', transitionType: 'unpublish', scheduledAt: due, tenantScope: 'global' },
    ])

    await scheduler.alarm()

    expect(mockExecuteCommand).not.toHaveBeenCalled()
    expect(store.get('e3')?.status).toBe('published')
    expect(state.getQueue()).toHaveLength(0)
    expect(getMetric('scheduler_transition_aborted_stale_total', { transition_type: 'unpublish' })).toBe(2)
  })

  it('POSITIVE CONTROL: a still-authorized publish executes, across ISO string formats', async () => {
    const dueMs = Date.now() - 60_000
    const canonical = new Date(dueMs).toISOString() // ...T..:..:000Z (what the DO queues)
    const offsetForm = canonical.replace('Z', '+00:00') // equivalent instant, different format
    store.set('ok1', { status: 'scheduled', publishAt: offsetForm, unpublishAt: null })
    await scheduler.addPendingTransition('ok1', 'publish', canonical, { tenantScope: 'global' })

    await scheduler.alarm()

    expect(executedIds).toEqual(['ok1'])
    expect(store.get('ok1')?.status).toBe('published')
    expect(mockLoggerWarn.mock.calls.filter((c) => c[0] === 'scheduler_transition_stale_aborted')).toHaveLength(0)
    expect(getMetric('scheduler_transition_aborted_stale_total', { transition_type: 'publish' })).toBe(0)
  })

  it('POSITIVE CONTROL: a still-authorized unpublish executes', async () => {
    const due = new Date(Date.now() - 60_000).toISOString()
    store.set('ok2', { status: 'published', publishAt: null, unpublishAt: due })
    await scheduler.addPendingTransition('ok2', 'unpublish', due, { tenantScope: 'global' })

    await scheduler.alarm()

    expect(executedIds).toEqual(['ok2'])
    expect(store.get('ok2')?.status).toBe('draft')
  })

  it('FAIL-CLOSED (W5-08): a D1 read failure never executes blind; a missing row passes through to the engine', async () => {
    // Missing row: entry deleted after arming — no row exists to publish
    // over, so the transition passes through to the engine exactly as
    // before (real engine: ENTRY_NOT_FOUND → bounded retry/exhaust; the
    // sweeper owns intent teardown). The stub records the execution and
    // finds no row to mutate.
    const due = new Date(Date.now() - 60_000).toISOString()
    await scheduler.addPendingTransition('ghost', 'publish', due, { tenantScope: 'global' })
    await scheduler.alarm()
    expect(executedIds).toEqual(['ghost'])
    expect(mockLoggerWarn.mock.calls.filter((c) => c[0] === 'scheduler_transition_stale_aborted')).toHaveLength(0)
    expect(mockLoggerWarn.mock.calls.filter((c) => c[0] === 'scheduler_transition_authority_unknown')).toHaveLength(0)

    // Broken DB (capable shape, query throws): read failure degrades to
    // 'unknown' → fail-closed: no blind execute, alarm requeues with backoff.
    executedIds.length = 0
    const brokenState = new LockedState()
    const brokenScheduler = new PublishScheduler(brokenState as unknown as DurableObjectState, {
      DB: { prepare: () => { throw new Error('D1 unavailable') } } as unknown as D1Database,
      CACHE: {},
    } as unknown as Env)
    const due2 = new Date(Date.now() - 30_000).toISOString()
    brokenState.setQueue([publishTransition('any', due2)])
    await brokenScheduler.alarm()
    expect(executedIds).toEqual([])
    expect(mockLoggerWarn.mock.calls.filter((c) => c[0] === 'scheduler_transition_authority_unknown')).toHaveLength(1)
    const queued = brokenState.getQueue()
    expect(queued).toHaveLength(1)
    expect(queued[0]?.entryId).toBe('any')
    expect(queued[0]?.retryCount ?? 0).toBeGreaterThanOrEqual(1)
  })
})
