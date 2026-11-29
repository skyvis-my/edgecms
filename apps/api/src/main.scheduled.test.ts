/**
 * Cron handler regression (round-2 blocker: handleScheduled had zero tests, so
 * a silently broken sweep was undetectable by CI).
 * Hypotheses:
 * - H1: a given cron runs exactly its planned sweeps and nothing else.
 * - H2: one throwing sweep does not stop the remaining sweeps of that trigger.
 * - H3: the retention cron passes bounded prune options to the relay.
 * - H4: every invocation bootstraps the worker before touching bindings.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { Env } from '@/env'

type SweepCall = { sweep: string; opts?: unknown }

const sweepCalls: SweepCall[] = []
let bootstrapCalls = 0
let failFirstSweep = false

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
})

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
    expect((outbox?.opts as { prune?: unknown }).prune).toBeUndefined()
  })

  it('passes bounded retention pruning on the daily trigger', async () => {
    const scheduled = await getScheduled()
    await scheduled({ cron: '0 3 * * *' }, mockWorkerEnv, executionCtx)
    expect(sweepCalls.map((call) => call.sweep)).toEqual(['webhook_outbox'])
    expect(sweepCalls[0]?.opts).toMatchObject({
      staleOnlyMs: 60_000,
      prune: { olderThanDays: 30, limit: 500 },
    })
  })

  it('isolates a failing sweep so later sweeps in the same trigger still run', async () => {
    failFirstSweep = true
    const scheduled = await getScheduled()
    await scheduled({ cron: '* * * * *' }, mockWorkerEnv, executionCtx)
    // retention_prune reuses the relay, hence the second webhook_outbox entry.
    expect(sweepCalls.map((call) => call.sweep)).toEqual([
      'schedule_intents',
      'webhook_outbox',
      'asset_gc',
      'cache_tags',
      'webhook_outbox',
    ])
    expect(sweepCalls[sweepCalls.length - 1]?.opts).toMatchObject({
      prune: { olderThanDays: 30, limit: 500 },
    })
  })
})
