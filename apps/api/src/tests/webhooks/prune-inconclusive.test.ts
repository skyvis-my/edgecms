/**
 * Round-8 lane (Defect 2, Medium): prune errors must not be reported as a
 * converged prune.
 *
 * pruneSent (outbox.repository.ts:469-475) and pruneFailedDeadDeliveries
 * (dead-letter.repository.ts:261-266) each caught every failure and RETURNED 0.
 * drainRetentionPrune treats an all-zero pass as `converged = true`, breaks before
 * the backlog COUNT, and the sweep resolves — so runSweep logs `cron_sweep_ok`
 * (main.ts:194) during a D1 outage: retention reporting claims success for work
 * that never ran. (webhooks.repository.ts pruneDeliveries has the same shape; that
 * file is owned by another lane, so it is only exercised through the sweep.)
 *
 * Chosen contract (smallest that keeps callers honest): the prunes REJECT with an
 * Error carrying `pruneInconclusive = true` (exported predicate
 * isRetentionPruneError). relayOutbox already propagates finalize errors, and the
 * drain loop now catches exactly that tag, records `inconclusive` + the error on
 * the summary (cron_retention_prune_inconclusive), and rethrows so the sweep fails
 * instead of logging cron_sweep_ok.
 *
 * RED BEFORE the fix: the repo prunes resolve(0) (not reject), and the scheduled
 * daily-window run logs cron_sweep_ok with converged:true while the rows survive.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { Env } from '@/env'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { outboxRepository, isRetentionPruneError } from '@/webhooks/outbox.repository'
import { pruneFailedDeadDeliveries } from '@/webhooks/dead-letter.repository'

const OLD = '2020-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

/**
 * Real D1 surface whose DELETE statements throw (simulated D1 outage); reads and
 * everything else stay genuine SQL so the prune's own select/claim paths still run.
 */
function poisoningDb(inner: D1Database, tables: string[]): D1Database {
  const poisonStatement = {
    bind: () => poisonStatement,
    all: async () => {
      throw new Error('simulated D1 outage')
    },
    run: async () => {
      throw new Error('simulated D1 outage')
    },
    first: async () => {
      throw new Error('simulated D1 outage')
    },
    raw: async () => {
      throw new Error('simulated D1 outage')
    },
  }
  return {
    prepare(sql: string) {
      const lower = sql.toLowerCase()
      if (tables.some((t) => lower.includes(`delete from "${t}"`))) return poisonStatement
      return inner.prepare(sql)
    },
    batch: (statements: unknown[]) => inner.batch(statements as never),
    exec: (sql: string) => inner.exec(sql),
    dump: () => inner.dump(),
  } as unknown as D1Database
}

async function seedSent(eventId: string, tenantScope = 'global') {
  await outboxRepository.enqueue(db, {
    eventId,
    eventType: 'entry.created',
    payload: {},
    tenantScope,
  })
  await harness.execute('UPDATE webhook_outbox SET status = ?, created_at = ? WHERE event_id = ?', [
    'sent',
    OLD,
    eventId,
  ])
}

async function outboxCount(): Promise<number> {
  const r = await harness.execute('SELECT COUNT(*) AS n FROM webhook_outbox')
  return Number(r.rows[0]?.[0] ?? 0)
}

describe('prune error contract (repository level, real D1)', () => {
  it('pruneSent rejects with a tagged inconclusive error instead of resolving 0', async () => {
    await seedSent('evt-prune-throw')
    const flaky = createDb(poisoningDb(harness.db, ['webhook_outbox']))

    const outcome: { ok?: unknown; err?: unknown } = await outboxRepository
      .pruneSent(flaky, { olderThanDays: 30 })
      .then((value) => ({ ok: value as unknown }))
      .catch((err: unknown) => ({ err }))

    expect(outcome.err).toBeInstanceOf(Error)
    expect(isRetentionPruneError(outcome.err)).toBe(true)
    // The row survives — the failure is inconclusive, not "nothing to prune".
    expect(await outboxCount()).toBe(1)
  })

  it('pruneFailedDeadDeliveries rejects with the same tagged error', async () => {
    const flaky = createDb(poisoningDb(harness.db, ['dead_deliveries']))

    const outcome: { ok?: unknown; err?: unknown } = await pruneFailedDeadDeliveries(flaky, {
      olderThanDays: 30,
    })
      .then((value) => ({ ok: value as unknown }))
      .catch((err: unknown) => ({ err }))

    expect(outcome.err).toBeInstanceOf(Error)
    expect(isRetentionPruneError(outcome.err)).toBe(true)
  })

  it('still returns a numeric 0 (not an error) when there is genuinely nothing to prune', async () => {
    expect(await outboxRepository.pruneSent(db, { olderThanDays: 30 })).toBe(0)
    expect(await pruneFailedDeadDeliveries(db, { olderThanDays: 30 })).toBe(0)
  })

  it('a genuine prune still deletes the old rows and reports the count', async () => {
    await seedSent('evt-healthy-prune')
    expect(await outboxRepository.pruneSent(db, { olderThanDays: 30 })).toBe(1)
    expect(await outboxCount()).toBe(0)
  })
})

// ── Sweep level: worker.scheduled must never log cron_sweep_ok for a throwing prune ──

const workerEnv = {
  DB: {} as D1Database,
  CACHE: {},
  MEDIA: {},
  ASSETS: {},
  WEBHOOK_QUEUE: {},
  PUBLISH_SCHEDULER: {},
} as unknown as Env

mock.module('cloudflare:workers', () => ({ env: workerEnv }))

const bootstrapModule = await import('@/runtime/bootstrap')
const intentsModule = await import('@/scheduling/schedule-intents.repository')
const snapshotModule = await import('@/cache/snapshot.service')
const assetsModule = await import('@/assets/assets.service')
const importsModule = await import('@/ai/imports.service')
mock.module('@/runtime/bootstrap', () => ({ ...bootstrapModule, ensureWorkerBootstrapped: async () => {} }))
mock.module('@/scheduling/schedule-intents.repository', () => ({
  ...intentsModule,
  sweepScheduleIntents: async () => undefined,
}))
mock.module('@/cache/snapshot.service', () => ({ ...snapshotModule, sweepCacheTags: async () => undefined }))
mock.module('@/assets/assets.service', () => ({
  ...assetsModule,
  assetsService: { ...assetsModule.assetsService, gcSoftDeleted: async () => undefined },
}))
mock.module('@/ai/imports.service', () => ({
  ...importsModule,
  aiImportService: { ...importsModule.aiImportService, purgeExpiredSources: async () => undefined },
}))
// outbox-relay deliberately stays REAL: the drain must fail on the genuine prune path.

let importCounter = 0
async function getScheduled() {
  importCounter += 1
  const mod = await import(`../../main?cb=${Date.now()}-${importCounter}`)
  return mod.scheduled as (controller: { cron: string; scheduledTime?: number }, env: Env, ctx: ExecutionContext) => Promise<void>
}

const executionCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext

describe('retention_prune sweep records an inconclusive outcome (real scheduled entry point)', () => {
  let logLines: string[] = []
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info }
  beforeEach(() => {
    logLines = []
    const capture = (...args: unknown[]) => {
      logLines.push(args.map((a) => String(a)).join(' '))
    }
    console.log = capture
    console.info = capture
    console.warn = capture
    console.error = capture
  })
  afterEach(() => {
    console.log = orig.log
    console.info = orig.info
    console.warn = orig.warn
    console.error = orig.error
  })

  const lineHas = (...needles: string[]) =>
    logLines.some((l) => needles.every((n) => l.includes(n)))

  it('a throwing prune never produces cron_sweep_ok for retention_prune', async () => {
    await seedSent('evt-sweep-outage')
    const envAt = { ...workerEnv, DB: poisoningDb(harness.db, ['webhook_outbox', 'dead_deliveries']) } as unknown as Env

    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: Date.UTC(2026, 0, 1, 3, 5) }, envAt, executionCtx)

    expect(lineHas('cron_sweep_ok', 'retention_prune')).toBe(false)
    expect(lineHas('cron_sweep_failed', 'retention_prune')).toBe(true)
    // The sweep records WHY: inconclusive with the prune error, not a silent success.
    expect(lineHas('cron_retention_prune_inconclusive')).toBe(true)
    // Nothing was actually pruned: the row survives the failed sweep.
    expect(await outboxCount()).toBe(1)
  })

  it('a healthy prune still converges and logs cron_sweep_ok', async () => {
    await seedSent('evt-sweep-healthy')
    const envAt = { ...workerEnv, DB: harness.db } as unknown as Env

    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: Date.UTC(2026, 0, 1, 3, 5) }, envAt, executionCtx)

    expect(lineHas('cron_sweep_ok', 'retention_prune')).toBe(true)
    expect(await outboxCount()).toBe(0)
  })
})
