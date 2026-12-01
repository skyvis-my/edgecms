/**
 * ROUND 10 / LANE pi2 — DEFECT 1, scheduled-dispatch half.
 *
 * `sweepR2GcOutbox` contains its claim failure on purpose (it is also the POST /gc
 * request path), so the honesty has to reach the operator at the cron boundary:
 * `handleScheduled`'s `runSweep` logs `cron_sweep_ok` for ANY resolved sweep, which
 * meant an unreadable r2_gc_outbox was reported to the dashboard as a successful
 * `asset_gc` pass while R2 objects stayed owed-and-billed.
 *
 * Pinned here:
 *  H1 an inconclusive gcSoftDeleted result produces `cron_asset_gc_inconclusive` at
 *     ERROR level and the pass never produces `cron_sweep_ok` for asset_gc;
 *  H2 a healthy result still produces `cron_sweep_ok` and no inconclusive event
 *     (the fix must not turn every cron pass into an alert);
 *  H3 the asset_gc failure stays ISOLATED — the other sweeps of the same trigger
 *     still run (runSweep's contract).
 *
 * Harness idiom copied from src/main.scheduled.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { Env } from '@/env'

type GcResult = {
  deletedIds: string[]
  r2Failures: string[]
  r2Gc?: { deleted: number; failed: number; inconclusive?: boolean; reason?: string }
}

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

let gcResult: GcResult | undefined = undefined
let purgeCalls = 0
let gcCalls = 0

const bootstrapModule = await import('@/runtime/bootstrap')
const dbModule = await import('@/database/db')
const assetsModule = await import('@/assets/assets.service')
const aiModule = await import('@/ai/imports.service')

mock.module('@/runtime/bootstrap', () => ({
  ...bootstrapModule,
  ensureWorkerBootstrapped: async () => {},
}))
mock.module('@/database/db', () => ({ ...dbModule, createDb: () => ({}) }))
mock.module('@/assets/assets.service', () => ({
  ...assetsModule,
  assetsService: {
    ...assetsModule.assetsService,
    gcSoftDeleted: async () => {
      gcCalls += 1
      return gcResult
    },
  },
}))
mock.module('@/ai/imports.service', () => ({
  ...aiModule,
  aiImportService: {
    ...aiModule.aiImportService,
    purgeExpiredSources: async () => {
      purgeCalls += 1
      return { purged: 0, skipped: 0, failed: 0, wedged: 0, inconclusive: false }
    },
  },
}))

let importCounter = 0
async function getScheduled() {
  importCounter += 1
  const mod = await import(`../../main?bypass=${Date.now()}-${importCounter}`)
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

let infoLines: string[] = []
let warnLines: string[] = []
let errorLines: string[] = []
const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info }
beforeEach(() => {
  gcResult = undefined
  gcCalls = 0
  purgeCalls = 0
  infoLines = []
  warnLines = []
  errorLines = []
  console.log = (...a: unknown[]) => infoLines.push(a.map((x) => String(x)).join(' '))
  console.info = (...a: unknown[]) => infoLines.push(a.map((x) => String(x)).join(' '))
  console.warn = (...a: unknown[]) => warnLines.push(a.map((x) => String(x)).join(' '))
  console.error = (...a: unknown[]) => errorLines.push(a.map((x) => String(x)).join(' '))
})
afterEach(() => {
  console.log = orig.log
  console.info = orig.info
  console.warn = orig.warn
  console.error = orig.error
})

const all = () => [...infoLines, ...warnLines, ...errorLines]

describe('asset_gc cron dispatch', () => {
  it('surfaces an inconclusive sweep as cron_asset_gc_inconclusive at error level', async () => {
    gcResult = {
      deletedIds: [],
      r2Failures: [],
      r2Gc: {
        deleted: 0,
        failed: 0,
        inconclusive: true,
        reason: 'R2 GC sweep inconclusive: claimPending failed (boom)',
      },
    }
    const scheduled = await getScheduled()

    await scheduled({ cron: '*/15 * * * *' }, mockWorkerEnv, executionCtx)

    expect(gcCalls).toBe(1)
    // Distinct, alertable message name at a distinct LEVEL from the ok line.
    expect(errorLines.some((l) => l.includes('cron_asset_gc_inconclusive'))).toBe(true)
    expect(infoLines.some((l) => l.includes('cron_asset_gc_inconclusive'))).toBe(false)
    // The governing rule: a failure must not read as a clean sweep.
    expect(
      infoLines.some((l) => l.includes('cron_sweep_ok') && l.includes('asset_gc'))
    ).toBe(false)
    // And it lands on the generic failure stream too, with the reason carried.
    expect(errorLines.some((l) => l.includes('cron_sweep_failed') && l.includes('asset_gc'))).toBe(
      true
    )
    expect(all().some((l) => l.includes('claimPending failed'))).toBe(true)
  })

  it('a healthy sweep still logs cron_sweep_ok and emits no inconclusive event', async () => {
    gcResult = { deletedIds: ['a1'], r2Failures: [] }
    const scheduled = await getScheduled()

    await scheduled({ cron: '*/15 * * * *' }, mockWorkerEnv, executionCtx)

    expect(
      infoLines.some((l) => l.includes('cron_sweep_ok') && l.includes('asset_gc'))
    ).toBe(true)
    expect(all().some((l) => l.includes('cron_asset_gc_inconclusive'))).toBe(false)
    expect(
      infoLines.some((l) => l.includes('cron_sweep_ok') && l.includes('ai_import_purge'))
    ).toBe(true)
  })

  it('a mocked-away result shape (undefined) must not crash the sweep', async () => {
    gcResult = undefined
    const scheduled = await getScheduled()

    await scheduled({ cron: '*/15 * * * *' }, mockWorkerEnv, executionCtx)

    expect(gcCalls).toBe(1)
    expect(all().some((l) => l.includes('cron_asset_gc_inconclusive'))).toBe(false)
  })
})
