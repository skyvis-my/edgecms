/**
 * Round-8 lane π (Defect 2, third site): `pruneDeliveries` must not report an
 * outage as "nothing to prune".
 *
 * The previous lane converted `outboxRepository.pruneSent`
 * (outbox.repository.ts:490-498) and `pruneFailedDeadDeliveries`
 * (dead-letter.repository.ts:262-269) to the tagged-error contract and reported,
 * verbatim, that "webhooks.repository.ts pruneDeliveries (:372-378) is confirmed
 * to still have the old shape … a deliveries-only failure can still converge as
 * ok". That is the gap closed here.
 *
 * Reachability is the same drain, unchanged: `drainRetentionPrune` (main.ts:117)
 * passes `prune: { …, deliveries: true }`, `relayOutbox`'s `finalize`
 * (outbox-relay.ts:113) awaits `pruneDeliveries` with no local handler, so a
 * deliveries-only D1 failure used to resolve `{ pruned: { deliveries: 0 } }` →
 * the drain saw all-zero → `converged = true` → `runSweep` logged
 * cron_sweep_ok while the ledger kept every row.
 *
 * Scope discipline (deliberate, from the lane before): this change touches ONLY
 * the error swallow. `pruneDeliveries`' tenant-scope widening, the `'all'`
 * sentinel and its parameter names stay exactly as they were — a delete widened
 * by an opted-in, logging system caller is not the defect class.
 *
 * Harness idiom is copied from src/tests/webhooks/prune-inconclusive.test.ts:
 * real D1 (migrations applied) + a DELETE-poisoned wrapper + the real
 * `worker.scheduled` entry point. No chain mocks.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { Env } from '@/env'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { isRetentionPruneError } from '@/webhooks/outbox.repository'
import { webhooksRepository } from '@/webhooks/webhooks.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'

const OLD = '2020-01-01T00:00:00.000Z'
const OLD_LATER = '2020-01-02T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

/**
 * Real D1 surface whose DELETE statements throw (simulated D1 outage); reads and
 * everything else stay genuine SQL so the prune's own select path still runs —
 * identical shape to the sibling prune-inconclusive harness.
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

async function seedWebhook(id: string, tenantId: string) {
  await harness.execute(
    'INSERT INTO webhooks (id, tenant_id, url, events, secret, enabled, retry_max_retries, retry_backoff, retry_timeout, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 5, ?6, 30, ?7, ?7)',
    [
      id,
      tenantId,
      `https://example.com/${id}`,
      '["entry.created"]',
      'secret-value',
      'exponential',
      OLD,
    ]
  )
}

/** Two aged 'delivered' rows: the older one is prune-eligible, the newest stays. */
async function seedPrunableDeliveries(webhookId = 'wh-del') {
  await seedWebhook(webhookId, 'global')
  await harness.execute(
    'INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts, next_retry_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)',
    [
      `${webhookId}-old`,
      webhookId,
      `${webhookId}-e1`,
      'entry.created',
      JSON.stringify({ id: `${webhookId}-e1`, event: 'entry.created' }),
      'delivered',
      null,
      OLD,
    ]
  )
  await harness.execute(
    'INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts, next_retry_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)',
    [
      `${webhookId}-new`,
      webhookId,
      `${webhookId}-e2`,
      'entry.created',
      JSON.stringify({ id: `${webhookId}-e2`, event: 'entry.created' }),
      'delivered',
      null,
      OLD_LATER,
    ]
  )
}

async function deliveryCount(): Promise<number> {
  const r = await harness.execute('SELECT COUNT(*) AS n FROM webhook_deliveries')
  return Number(r.rows[0]?.[0] ?? 0)
}

describe('pruneDeliveries error contract (repository level, real D1)', () => {
  it('rejects with a tagged inconclusive error instead of resolving 0', async () => {
    await seedPrunableDeliveries()
    const flaky = createDb(poisoningDb(harness.db, ['webhook_deliveries']))

    const outcome: { ok?: unknown; err?: unknown } = await webhooksRepository
      .pruneDeliveries(flaky, { olderThanDays: 30, limit: 100 })
      .then((value) => ({ ok: value as unknown }))
      .catch((err: unknown) => ({ err }))

    expect(outcome.err).toBeInstanceOf(Error)
    expect(isRetentionPruneError(outcome.err)).toBe(true)
    // The rows survive — a failed prune is inconclusive, not "nothing to prune".
    expect(await deliveryCount()).toBe(2)
  })

  it('still returns a numeric 0 (not an error) when there is genuinely nothing to prune', async () => {
    expect(await webhooksRepository.pruneDeliveries(db, { olderThanDays: 30 })).toBe(0)
  })

  it('a genuine prune still deletes the eligible row and reports the count', async () => {
    await seedPrunableDeliveries()
    expect(await webhooksRepository.pruneDeliveries(db, { olderThanDays: 30, limit: 100 })).toBe(1)
    expect(await deliveryCount()).toBe(1)
  })
})

// ── Relay level: the throw must escape finalize() rather than become pruned.deliveries = 0 ──

describe('relayOutbox propagates a deliveries-only prune failure', () => {
  it('rejects with the tagged error instead of resolving pruned.deliveries = 0', async () => {
    await seedPrunableDeliveries('wh-relay')
    const flaky = createDb(poisoningDb(harness.db, ['webhook_deliveries']))

    const outcome: { ok?: unknown; err?: unknown } = await relayOutbox(flaky, undefined, null, {
      prune: { olderThanDays: 30, limit: 100, deliveries: true },
    })
      .then((value) => ({ ok: value as unknown }))
      .catch((err: unknown) => ({ err }))

    expect(outcome.ok).toBeUndefined()
    expect(isRetentionPruneError(outcome.err)).toBe(true)
  })
})

// ── Sweep level: worker.scheduled must never log cron_sweep_ok for a deliveries-only failure ──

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
// outbox-relay and webhooks.repository deliberately stay REAL: the drain must fail
// on the genuine pruneDeliveries path.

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

describe('retention_prune sweep records an inconclusive outcome for a deliveries-only failure', () => {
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

  it('a deliveries-only prune failure never produces cron_sweep_ok for retention_prune', async () => {
    await seedPrunableDeliveries('wh-sweep')
    // ONLY webhook_deliveries is poisoned: the outbox and dead-letter prunes
    // genuinely succeed with 0, so this isolates the deliveries swallow.
    const envAt = { ...workerEnv, DB: poisoningDb(harness.db, ['webhook_deliveries']) } as unknown as Env

    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: Date.UTC(2026, 0, 1, 3, 5) }, envAt, executionCtx)

    expect(lineHas('cron_sweep_ok', 'retention_prune')).toBe(false)
    expect(lineHas('cron_sweep_failed', 'retention_prune')).toBe(true)
    // The sweep records WHY: inconclusive with the prune error, not a silent success.
    expect(lineHas('cron_retention_prune_inconclusive')).toBe(true)
    // Nothing was pruned: both rows survive the failed sweep.
    expect(await deliveryCount()).toBe(2)
  })

  it('a healthy deliveries prune still converges and logs cron_sweep_ok', async () => {
    await seedPrunableDeliveries('wh-healthy')
    const envAt = { ...workerEnv, DB: harness.db } as unknown as Env

    const scheduled = await getScheduled()
    await scheduled({ cron: '*/5 * * * *', scheduledTime: Date.UTC(2026, 0, 1, 3, 5) }, envAt, executionCtx)

    expect(lineHas('cron_sweep_ok', 'retention_prune')).toBe(true)
    expect(await deliveryCount()).toBe(1)
  })
})
