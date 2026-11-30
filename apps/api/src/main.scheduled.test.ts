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
  const mod = await import(`./main?bypass=${Date.now()}-${importCounter}`)
  return mod.scheduled as (
    controller: { cron: string },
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

describe('worker.scheduled', () => {
  it('runs only the sweeps planned for the 5-minute trigger', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.map((call) => call.sweep)).toEqual(['schedule_intents', 'webhook_outbox'])
    expect(bootstrapCalls).toBe(1)
  })

  it('keeps stale-row handoff semantics on the frequent outbox relay', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *' }, mockWorkerEnv, executionCtx)
    const outbox = sweepCalls.find((call) => call.sweep === 'webhook_outbox')
    expect(outbox?.opts).toMatchObject({ limit: 50, staleOnlyMs: 60_000 })
    expect(pruneOf(outbox)).toBeUndefined()
  })

  it('runs the light single-pass prune on the 30-minute trigger, without relaying', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '*/30 * * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.map((call) => call.sweep)).toEqual(['cache_tags', 'webhook_outbox'])
    const light = sweepCalls[1]
    expect(limitOf(light)).toBe(0)
    expect(pruneOf(light)).toEqual({ olderThanDays: 30, limit: 1000, deliveries: true })
  })

  it('passes bounded retention pruning on the daily trigger', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '0 3 * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.map((call) => call.sweep)).toEqual(['webhook_outbox'])
    expect(sweepCalls[0]?.opts).toMatchObject({
      staleOnlyMs: 60_000,
      limit: 50,
      prune: { olderThanDays: 30, limit: 1000 },
    })
  })

  it('isolates a failing sweep so later sweeps in the same trigger still run', async () => {
    failFirstSweep = true
    const scheduled = await getScheduled()
    await scheduled({ cron: '* * * * *' }, mockWorkerEnv, executionCtx)
    // retention_prune_light and retention_prune both reuse the relay, hence 3 webhook_outbox rows.
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
      'cache_tags',
      'webhook_outbox',
      'webhook_outbox',
    ])
    expect(sweepCalls[sweepCalls.length - 1]?.opts).toMatchObject({
      limit: 50,
      prune: { olderThanDays: 30, limit: 1000 },
    })
  })

  it('drains the retention prune until a pass removes nothing', async () => {
    relayScript = [
      { pruned: { outbox: 1000, deadDeliveries: 1000 } },
      { pruned: { outbox: 1000, deadDeliveries: 40 } },
      { pruned: { outbox: 300, deadDeliveries: 0 } },
      { pruned: { outbox: 0, deadDeliveries: 0 } },
    ]
    const scheduled = await getScheduled()
    await scheduled({ cron: '0 3 * * *' }, mockWorkerEnv, executionCtx)
    // One call per pass, and no extra pass after the zero-row pass.
    expect(sweepCalls).toHaveLength(4)
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'webhook_outbox',
      'webhook_outbox',
      'webhook_outbox',
      'webhook_outbox',
    ])
    // H5: only the first pass relays.
    expect(sweepCalls.map(limitOf)).toEqual([50, 0, 0, 0])
    expect(pruneOf(sweepCalls[1])).toEqual({ olderThanDays: 30, limit: 1000, deliveries: true })
  })

  it('continues draining when only the delivery ledger still has eligible rows', async () => {
    relayScript = [
      { pruned: { outbox: 0, deadDeliveries: 0, deliveries: 1000 } },
      { pruned: { outbox: 0, deadDeliveries: 0, deliveries: 20 } },
      { pruned: { outbox: 0, deadDeliveries: 0, deliveries: 0 } },
    ]
    const scheduled = await getScheduled()
    await scheduled({ cron: '0 3 * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.map(limitOf)).toEqual([50, 0, 0])
  })

  it('stops after one pass when the prune result is unmeasurable, and never throws', async () => {
    relayScript = [{}]
    const scheduled = await getScheduled()
    await scheduled({ cron: '0 3 * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls).toHaveLength(1)
  })

  it('bounds the drain at maxPasses even when rows never run out', async () => {
    // Script never yields a zero pass; the budget must stop the loop. The backlog COUNT then hits
    // the un-mocked env.DB ({}), which must be swallowed rather than failing the sweep.
    relayScript = Array.from({ length: 100 }, () => ({
      pruned: { outbox: 1000, deadDeliveries: 1000 },
    }))
    const scheduled = await getScheduled()
    await scheduled({ cron: '0 3 * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.length).toBeGreaterThan(1)
    expect(sweepCalls.length).toBeLessThanOrEqual(20)
    expect(sweepCalls.every((call) => call.sweep === 'webhook_outbox')).toBe(true)
  })
})
