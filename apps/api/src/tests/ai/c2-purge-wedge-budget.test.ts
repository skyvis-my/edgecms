/**
 * Round-8 lane (Defect 1, High): the retention purge had a permanent
 * head-of-line wedge.
 *
 * purgeExpiredSources selected with `orderBy(asc(expiresAt))` + `limit(50)` and every
 * failure branch only did `failed++; continue` — nothing was stamped, skipped, or
 * counted against a retry budget. The ≤50 oldest failing rows were therefore
 * re-selected forever, rows 51+ past expiry were never reached, and
 * `remaining = candidates.length === limit` could not distinguish "wedged" from
 * "drained" while the sweep kept reporting a healthy, making-progress result.
 *
 * Pinned here with real-SQL execution proofs (the c1-purge-sweep-registration standard):
 *  - each failure stamps a bounded attempt marker INSIDE purge_audit_json (no new
 *    column — the drizzle journal is deliberately desynchronized, a migration is not
 *    available); after MAX_PURGE_ATTEMPTS (5) consecutive failed cycles the row is
 *    excluded from the window until a daily re-probe, so failing rows cannot own the
 *    window or starve later-expiring rows;
 *  - the result reports `wedged` (and `inconclusive` for unreadable states) instead
 *    of implying convergence;
 *  - worker.scheduled must NOT log a clean `cron_sweep_ok` for ai_import_purge while
 *    rows sit wedged — the operator sees `cron_sweep_failed` + `ai_import_purge_wedged`;
 *  - `opts.tenantId === ''` must not silently mean "all tenants" (the same
 *    falsy-means-unbounded class the sibling prunes already fixed with !== undefined).
 *
 * RED BEFORE the fix: failing rows never accrue markers (audit stays null), the 6th
 * pass still re-selects and re-fails (failed=1, no wedged field), limit-1 passes keep
 * picking the oldest failing row and never reach the healthy one, an empty tenantId
 * purges EVERY tenant, a failed read returns a clean all-zero result, and the wedge
 * state logs cron_sweep_ok.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { Env } from '@/env'
import { createDb, type Database } from '@/database/db'
import { aiImportSources } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'tenant-acme'
const OTHER = 'tenant-other'
const BATCH = 'batch-c2'
const DAY = 24 * 60 * 60 * 1000
/** The pinned attempt budget: 5 consecutive failing cycles, then excluded (daily re-probe). */
const MAX_ATTEMPTS = 5

const mediaDelete = mock(async (_key: string) => undefined)
const waitUntil = mock((_promise: unknown) => undefined)
const executionCtx = {
  waitUntil,
  passThroughOnException: () => {},
} as unknown as ExecutionContext

const workerEnv = {
  DB: {} as D1Database,
  CACHE: {},
  MEDIA: { delete: mediaDelete, put: async (_k: string) => undefined },
  ASSETS: {},
  WEBHOOK_QUEUE: {},
  PUBLISH_SCHEDULER: {},
} as unknown as Env

// Must be registered before any import that resolves the Workers shim.
mock.module('cloudflare:workers', () => ({ env: workerEnv }))

const bootstrapModule = await import('@/runtime/bootstrap')
const intentsModule = await import('@/scheduling/schedule-intents.repository')
const relayModule = await import('@/webhooks/outbox-relay')
const snapshotModule = await import('@/cache/snapshot.service')
const assetsModule = await import('@/assets/assets.service')
mock.module('@/runtime/bootstrap', () => ({ ...bootstrapModule, ensureWorkerBootstrapped: async () => {} }))
mock.module('@/scheduling/schedule-intents.repository', () => ({
  ...intentsModule,
  sweepScheduleIntents: async () => undefined,
}))
mock.module('@/webhooks/outbox-relay', () => ({ ...relayModule, relayOutbox: async () => undefined }))
mock.module('@/cache/snapshot.service', () => ({ ...snapshotModule, sweepCacheTags: async () => undefined }))
mock.module('@/assets/assets.service', () => ({
  ...assetsModule,
  assetsService: { ...assetsModule.assetsService, gcSoftDeleted: async () => undefined },
}))

// Stays real: the wedge must be proven through the actual service + actual SQL.
const { aiImportService } = await import('@/ai/imports.service')

type ScheduledHandler = (controller: { cron: string }, env: Env, ctx: ExecutionContext) => Promise<void>
let importCounter = 0
async function getScheduled(): Promise<ScheduledHandler> {
  importCounter += 1
  const mod = await import(`../../main?bypass=${Date.now()}-${importCounter}`)
  return mod.scheduled as ScheduledHandler
}

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  mediaDelete.mockClear()
  mediaDelete.mockImplementation(async (_key: string) => undefined)
  waitUntil.mockClear()
  harness = await createRealD1()
  db = createDb(harness.db)
  const envWithDb = workerEnv as unknown as { DB: D1Database }
  envWithDb.DB = harness.db
})

afterEach(() => harness?.close())

async function seedBatch(tenantId: string, id: string): Promise<void> {
  await harness.execute(
    `INSERT INTO ai_import_batches (id, tenant_id, created_by_user_id, status, intent, created_at, updated_at)
     VALUES (?, ?, 'user-1', 'draft', 'seed', ?, ?)`,
    [id, tenantId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z']
  )
}

async function seedSource(params: {
  id: string
  tenantId: string
  batchId: string
  kind: 'text' | 'file'
  expiresAt: string
  r2ObjectKey?: string
  extractedText?: string
  purgeAuditJson?: string
}): Promise<void> {
  await harness.execute(
    `INSERT INTO ai_import_sources
       (id, batch_id, tenant_id, kind, expires_at, purged_at, r2_object_key, extracted_text,
        purge_audit_json, extraction_status, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'ready', '2026-01-01T00:00:00.000Z')`,
    [
      params.id,
      params.batchId,
      params.tenantId,
      params.kind,
      params.expiresAt,
      params.r2ObjectKey ?? null,
      params.extractedText ?? null,
      params.purgeAuditJson ?? null,
    ]
  )
}

async function auditOf(id: string): Promise<Record<string, unknown> | null> {
  const r = await harness.execute(
    'SELECT purge_audit_json, purged_at FROM ai_import_sources WHERE id = ?',
    [id]
  )
  const row = r.rows[0]
  if (!row || row[0] == null) return null
  return JSON.parse(String(row[0])) as Record<string, unknown>
}

const expiredEarly = '2026-01-02T00:00:00.000Z'
const expiredLater = '2026-01-03T00:00:00.000Z'
const NOW = Date.parse('2026-02-01T00:00:00.000Z')

describe('purge attempt budget (Defect 1, real D1)', () => {
  it('stamps an attempt marker on every failing row and stops selecting it once the budget is spent', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-wedge',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expiredEarly,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-wedge/x.png`,
      extractedText: 'kept until the delete lands',
    })
    const env = {
      MEDIA: {
        delete: async (_key: string) => {
          throw new Error('R2 unavailable')
        },
      },
    } as unknown as Env

    for (let pass = 1; pass <= MAX_ATTEMPTS; pass++) {
      const result = await aiImportService.purgeExpiredSources(db, env, {
        tenantId: TENANT,
        now: NOW,
      })
      expect(result.purged).toBe(0)
      expect(result.failed).toBe(1)
      const audit = await auditOf('src-wedge')
      expect(audit).not.toBeNull()
      expect(audit?.reason).toBe('purge_attempt_failed')
      expect(audit?.purgeAttempts).toBe(pass)
      expect(audit?.lastFailureStage).toBe('media_delete')
    }

    // Budget spent: the row is out of the window, reported as wedged, and the purge
    // no longer pretends the failure was fresh progress.
    const after = await aiImportService.purgeExpiredSources(db, env, { tenantId: TENANT, now: NOW })
    expect(after.failed).toBe(0)
    expect(after.purged).toBe(0)
    expect(after.remaining).toBe(false)
    expect(after.wedged).toBe(1)

    // Still never stamped as purged — the retention debt is owed, not hidden.
    const live = await harness.execute('SELECT purged_at FROM ai_import_sources WHERE id = ?', [
      'src-wedge',
    ])
    expect(live.rows[0]?.[0]).toBeNull()

    // A day later the row gets exactly one more probe (it must not vanish forever
    // silently — the wedge stays reported) instead of owning every 15-minute window.
    const reprobe = await aiImportService.purgeExpiredSources(db, env, {
      tenantId: TENANT,
      now: NOW + 25 * DAY,
    })
    expect(reprobe.failed).toBe(1)
    expect((await auditOf('src-wedge'))?.purgeAttempts).toBe(MAX_ATTEMPTS + 1)
  })

  it('deprioritises a failing row so a healthy later-expiring row still gets purged inside the limit', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-bad',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expiredEarly,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-bad/x.png`,
    })
    await seedSource({
      id: 'src-good',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'text',
      expiresAt: expiredLater,
      extractedText: 'payload past its retention window',
    })
    const env = {
      MEDIA: {
        delete: async () => {
          throw new Error('R2 unavailable')
        },
      },
    } as unknown as Env

    const first = await aiImportService.purgeExpiredSources(db, env, {
      tenantId: TENANT,
      now: NOW,
      limit: 1,
    })
    expect(first.failed).toBe(1)

    // Second pass with the same one-row budget: the marked row must sink behind the
    // untried one, so src-good is purged instead of src-bad starving it forever.
    const second = await aiImportService.purgeExpiredSources(db, env, {
      tenantId: TENANT,
      now: NOW,
      limit: 1,
    })
    expect(second.purged).toBe(1)
    const [good] = await db
      .select({ purgedAt: aiImportSources.purgedAt })
      .from(aiImportSources)
      .where(eq(aiImportSources.id, 'src-good'))
    expect(good?.purgedAt).not.toBeNull()
  })

  it('does not let a failed candidate read masquerade as a clean zero sweep', async () => {
    const poison = {
      prepare(sql: string) {
        if (sql.toLowerCase().includes('ai_import_sources')) {
          throw new Error('simulated D1 outage')
        }
        throw new Error('unexpected statement in purge read test')
      },
    } as unknown as D1Database
    const poisonedDb = createDb(poison)

    const result = await aiImportService.purgeExpiredSources(poisonedDb, workerEnv, {
      tenantId: TENANT,
      now: NOW,
    })
    expect(result.inconclusive).toBe(true)
    expect(result.remaining).toBe(false)
  })
})

describe('purge tenant scoping is falsy-safe (Defect 1 tail)', () => {
  it('treats tenantId = "" as an (impossible) tenant filter, never as all tenants', async () => {
    await seedBatch(TENANT, BATCH)
    await seedBatch(OTHER, 'batch-c2-other')
    await seedSource({
      id: 'mine',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expiredEarly,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/mine/a.png`,
    })
    await seedSource({
      id: 'theirs',
      tenantId: OTHER,
      batchId: 'batch-c2-other',
      kind: 'file',
      expiresAt: expiredEarly,
      r2ObjectKey: `${OTHER}/ai-imports/batch-c2-other/theirs/b.png`,
    })

    const result = await aiImportService.purgeExpiredSources(db, workerEnv, {
      tenantId: '',
      now: NOW,
    })

    expect(mediaDelete).not.toHaveBeenCalled()
    expect(result.purged).toBe(0)
    const unpurged = await harness.execute('SELECT COUNT(*) AS n FROM ai_import_sources WHERE purged_at IS NULL')
    expect(Number(unpurged.rows[0]?.[0])).toBe(2)
  })
})

describe('ai_import_purge wedge is surfaced by the cron sweep (real scheduled entry point)', () => {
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

  const okForPurge = () =>
    logLines.some((l) => l.includes('cron_sweep_ok') && l.includes('ai_import_purge'))
  const failedForPurge = () =>
    logLines.some((l) => l.includes('cron_sweep_failed') && l.includes('ai_import_purge'))

  it('never logs a clean cron_sweep_ok while a row is permanently wedged', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-permwedge',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expiredEarly,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-permwedge/x.png`,
      purgeAuditJson: JSON.stringify({
        reason: 'purge_attempt_failed',
        purgeAttempts: MAX_ATTEMPTS,
        lastAttemptAt: new Date().toISOString(),
        lastFailureStage: 'media_delete',
        lastError: 'R2 unavailable',
      }),
    })

    const scheduled = await getScheduled()
    const envAt = {
      ...workerEnv,
      DB: harness.db,
    } as unknown as Env
    await scheduled({ cron: '*/15 * * * *' }, envAt, executionCtx)

    expect(failedForPurge()).toBe(true)
    expect(okForPurge()).toBe(false)
    // The object was never deleted and the row was never stamped: the wedge is the
    // honest state, and it must be visible in the operator log stream.
    expect(mediaDelete).not.toHaveBeenCalled()
    const row = await harness.execute(
      'SELECT purged_at FROM ai_import_sources WHERE id = ?',
      ['src-permwedge']
    )
    expect(row.rows[0]?.[0]).toBeNull()
  })

  it('still logs cron_sweep_ok for a healthy purge that actually converged', async () => {
    await seedBatch(TENANT, BATCH)
    await seedSource({
      id: 'src-healthy',
      tenantId: TENANT,
      batchId: BATCH,
      kind: 'file',
      expiresAt: expiredEarly,
      r2ObjectKey: `${TENANT}/ai-imports/${BATCH}/src-healthy/x.png`,
    })

    const scheduled = await getScheduled()
    const envAt = { ...workerEnv, DB: harness.db } as unknown as Env
    await scheduled({ cron: '*/15 * * * *' }, envAt, executionCtx)

    expect(mediaDelete).toHaveBeenCalledWith(`${TENANT}/ai-imports/${BATCH}/src-healthy/x.png`)
    expect(okForPurge()).toBe(true)
    expect(failedForPurge()).toBe(false)
  })
})
