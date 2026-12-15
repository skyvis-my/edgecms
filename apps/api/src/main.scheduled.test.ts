/**
 * Cron handler regression (round-1 runtime gates fix #2; round-2 Finding 3 update).
 * Hypotheses:
 * - H1: a given cron runs exactly its planned sweeps and nothing else.
 * - H2: one throwing sweep does not stop the remaining sweeps of that trigger.
 * - H3: the retention cron drains the bounded prune to convergence instead of
 *   issuing one 500-row call per day, and stops safely when a pass cannot be
 *   measured (no WEBHOOK_QUEUE binding / degraded driver).
 * - H4: every invocation bootstraps the worker before touching bindings.
 * - H5: draining never turns into extra queue.send work — only the first pass relays.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { Env } from '@/env'

type SweepCall = { sweep: string; opts?: unknown }
type RelayResult = { pruned?: { outbox: number; deadDeliveries: number; deliveries?: number } }

const sweepCalls: SweepCall[] = []
let bootstrapCalls = 0
let failFirstSweep = false
/** Scripted relayOutbox returns for the current test; null = return undefined (unmeasurable). */
let relayScript: RelayResult[] | null = null

const mockWorkerEnv = {
  DB: {},
  CACHE: {},
  MEDIA: {},
  ASSETS: {},
  WEBHOOK_QUEUE: {},
  PUBLISH_SCHEDULER: {},
} as unknown as Env

// Must be registered before any import that resolves the Workers shim.
mock.module('cloudflare:workers', () => ({ env: mockWorkerEnv }))

const intentsModule = await import('@/scheduling/schedule-intents.repository')
const relayModule = await import('@/webhooks/outbox-relay')
const snapshotModule = await import('@/cache/snapshot.service')
const assetsModule = await import('@/assets/assets.service')
const bootstrapModule = await import('@/runtime/bootstrap')
const dbModule = await import('@/database/db')

mock.module('@/runtime/bootstrap', () => ({
  ...bootstrapModule,
  ensureWorkerBootstrapped: async () => {
    bootstrapCalls += 1
  },
}))
// DB.prepare is intentionally absent: the non-converged backlog COUNT must degrade, not throw out
// of the sweep. Tests that reach it prove the swallow.
mock.module('@/database/db', () => ({ ...dbModule, createDb: () => ({}) }))
mock.module('@/scheduling/schedule-intents.repository', () => ({
  ...intentsModule,
  sweepScheduleIntents: async () => {
    sweepCalls.push({ sweep: 'schedule_intents' })
    if (failFirstSweep) throw new Error('simulated intent sweep failure')
  },
}))
mock.module('@/webhooks/outbox-relay', () => ({
  ...relayModule,
  relayOutbox: async (_db: unknown, _queue: unknown, _build: unknown, opts?: unknown) => {
    sweepCalls.push({ sweep: 'webhook_outbox', opts })
    if (!relayScript) return undefined
    // Exhausted script means "nothing left to delete", so a correct loop terminates naturally
    // and a runaway loop is bounded by the caller's own maxPasses.
    return relayScript.shift() ?? { pruned: { outbox: 0, deadDeliveries: 0 } }
  },
}))
mock.module('@/cache/snapshot.service', () => ({
  ...snapshotModule,
  sweepCacheTags: async () => {
    sweepCalls.push({ sweep: 'cache_tags' })
  },
}))
mock.module('@/assets/assets.service', () => ({
  ...assetsModule,
  assetsService: {
    ...assetsModule.assetsService,
    gcSoftDeleted: async () => {
      sweepCalls.push({ sweep: 'asset_gc' })
    },
  },
}))

let importCounter = 0
async function getScheduled() {
  importCounter += 1
  const mod = await import(`./main?cb=${Date.now()}-${importCounter}`)
  return mod.scheduled as (
    controller: { cron: string; scheduledTime?: number },
    env: Env,
    ctx: ExecutionContext
  ) => Promise<void>
}

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext

beforeEach(() => {
  sweepCalls.length = 0
  bootstrapCalls = 0
  failFirstSweep = false
  relayScript = null
})

const pruneOf = (call: SweepCall | undefined) =>
  (call?.opts as
    | { prune?: { olderThanDays?: number; limit?: number; tenantId?: string; deliveries?: boolean } }
    | undefined)?.prune
const limitOf = (call: SweepCall | undefined) =>
  (call?.opts as { limit?: number } | undefined)?.limit

// 03:05 UTC: inside the daily-sweep window gated on scheduledTime.
const DAILY_WINDOW_TIME = Date.UTC(2026, 0, 1, 3, 5)

describe('worker.scheduled', () => {
  it('runs only the frequent sweeps on the 5-minute trigger outside the daily window', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *' }, mockWorkerEnv, executionCtx)
    // ai_import_purge and rag_reindex run on this tick too but record no
    // sweepCall in these mocks; cache_tags + retention_prune are gated off
    // outside the 03:00 UTC window (and with no scheduledTime at all).
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
    ])
    expect(bootstrapCalls).toBe(1)
  })

  it('keeps stale-row handoff semantics on the frequent outbox relay', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *' }, mockWorkerEnv, executionCtx)
    const outbox = sweepCalls.find((call) => call.sweep === 'webhook_outbox')
    expect(outbox?.opts).toMatchObject({ limit: 50, staleOnlyMs: 60_000 })
    expect(pruneOf(outbox)).toBeUndefined()
  })

  it('falls back to all sweeps on the removed 30-minute trigger (legacy config)', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/30 * * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
      'cache_tags',
      'webhook_outbox',
    ])
  })

  it('passes bounded retention pruning inside the daily window', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: DAILY_WINDOW_TIME }, mockWorkerEnv, executionCtx)
    // Frequent sweeps first (SWEEP_NAMES order), then the daily pair:
    // cache_tags, then the retention drain relaying as webhook_outbox.
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
      'cache_tags',
      'webhook_outbox',
    ])
    expect(sweepCalls[sweepCalls.length - 1]?.opts).toMatchObject({
      staleOnlyMs: 60_000,
      limit: 50,
      prune: { olderThanDays: 30, limit: 1000 },
    })
  })

  it('isolates a failing sweep so later sweeps in the same trigger still run', async () => {
    failFirstSweep = true
    const scheduled = await getScheduled()
    await scheduled({ cron: '* * * * *' }, mockWorkerEnv, executionCtx)
    // webhook_outbox sweep + retention_prune drain both reuse the relay.
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
      'cache_tags',
      'webhook_outbox',
    ])
    expect(sweepCalls[sweepCalls.length - 1]?.opts).toMatchObject({
      limit: 50,
      prune: { olderThanDays: 30, limit: 1000 },
    })
  })

  it('drains the retention prune until a pass removes nothing', async () => {
    // First entry feeds the frequent webhook_outbox relay on the same tick;
    // the drain passes consume the rest, exactly as before.
    relayScript = [
      { pruned: { outbox: 0, deadDeliveries: 0 } },
      { pruned: { outbox: 1000, deadDeliveries: 1000 } },
      { pruned: { outbox: 1000, deadDeliveries: 40 } },
      { pruned: { outbox: 300, deadDeliveries: 0 } },
      { pruned: { outbox: 0, deadDeliveries: 0 } },
    ]
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: DAILY_WINDOW_TIME }, mockWorkerEnv, executionCtx)
    // Frequent sweeps (prefix), cache_tags, then one relay call per drain pass.
    expect(sweepCalls).toHaveLength(8)
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
      'cache_tags',
      'webhook_outbox',
      'webhook_outbox',
      'webhook_outbox',
      'webhook_outbox',
    ])
    // H5: only the first drain pass relays.
    expect(sweepCalls.slice(4).map(limitOf)).toEqual([50, 0, 0, 0])
    expect(pruneOf(sweepCalls[5])).toEqual({ olderThanDays: 30, limit: 1000, deliveries: true })
  })

  it('continues draining when only the delivery ledger still has eligible rows', async () => {
    // First entry feeds the frequent webhook_outbox relay on the same tick.
    relayScript = [
      { pruned: { outbox: 0, deadDeliveries: 0 } },
      { pruned: { outbox: 0, deadDeliveries: 0, deliveries: 1000 } },
      { pruned: { outbox: 0, deadDeliveries: 0, deliveries: 20 } },
      { pruned: { outbox: 0, deadDeliveries: 0, deliveries: 0 } },
    ]
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: DAILY_WINDOW_TIME }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.slice(4).map(limitOf)).toEqual([50, 0, 0])
  })

  it('stops after one pass when the prune result is unmeasurable, and never throws', async () => {
    relayScript = [{}]
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: DAILY_WINDOW_TIME }, mockWorkerEnv, executionCtx)
    // Frequent prefix (3 recorded) + cache_tags + the single drain pass.
    expect(sweepCalls).toHaveLength(5)
  })

  it('bounds the drain at maxPasses even when rows never run out', async () => {
    // Script never yields a zero pass; the budget must stop the loop. The backlog COUNT then hits
    // the un-mocked env.DB ({}), which must be swallowed rather than failing the sweep.
    relayScript = Array.from({ length: 100 }, () => ({
      pruned: { outbox: 1000, deadDeliveries: 1000 },
    }))
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: DAILY_WINDOW_TIME }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.length).toBeGreaterThan(1)
    // 4 recorded pre-drain sweeps + at most maxPasses (20) drain passes.
    expect(sweepCalls.length).toBeLessThanOrEqual(24)
    expect(sweepCalls.slice(4).every((call) => call.sweep === 'webhook_outbox')).toBe(true)
  })
})
