/**
 * Round-5 lane c1-ai-import-apply — item 6 (Medium): the retention promise was written
 * but never enforced.
 *
 * Every aiImportSources row is written with an expiresAt stamp and the schema carries the
 * purged_at / purge_audit_json ledger columns, yet purgeExpiredSources had zero callers, so
 * uploaded files and extracted text lived forever. Pinned here:
 *  - the dispatch plan names the sweep and binds it to exactly one cron slot;
 *  - the two existing plan invariants (single coverage, unknown-cron fan-out) still hold
 *    with the new member;
 *  - the real worker.scheduled entry point runs it against the real D1 adapter built from
 *    env.DB, deleting the R2 object and stamping the ledger row.
 *
 * RED BEFORE the fix: with no ai_import_purge member the scheduled handler purges nothing,
 * and the plan assertions fail on the missing name.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { and, eq, isNotNull } from 'drizzle-orm'
import type { Env } from '@/env'
import { createDb } from '@/database/db'
import { aiImportBatches, aiImportSources } from '@/database/schema'
import { CRON_SWEEPS, SWEEP_NAMES, sweepsForCron } from '@/runtime/cron-sweeps'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const mediaDelete = mock(async (_key: string) => undefined)
const mediaPut = mock(async (_key: string) => undefined)
const waitUntil = mock((_promise: unknown) => undefined)

let harness: RealD1Harness
const workerEnv = {
  DB: {} as D1Database,
  CACHE: {},
  MEDIA: { delete: mediaDelete, put: mediaPut },
  ASSETS: {},
  WEBHOOK_QUEUE: {},
  PUBLISH_SCHEDULER: {},
} as unknown as Env

// Must be registered before any import that resolves the Workers shim.
mock.module('cloudflare:workers', () => ({ env: workerEnv }))

const intentsModule = await import('@/scheduling/schedule-intents.repository')
const relayModule = await import('@/webhooks/outbox-relay')
const snapshotModule = await import('@/cache/snapshot.service')
const assetsModule = await import('@/assets/assets.service')
const bootstrapModule = await import('@/runtime/bootstrap')

mock.module('@/runtime/bootstrap', () => ({
  ...bootstrapModule,
  ensureWorkerBootstrapped: async () => {},
}))
// createDb stays real: the purge must reach the real D1 adapter. The neighbours are stubbed
// only so their own bindings cannot mask which sweep did the work.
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

type ScheduledCron = { cron: string; scheduledTime?: number }
type ScheduledHandler = (controller: ScheduledCron, env: Env, ctx: ExecutionContext) => Promise<void>

let importCounter = 0
async function getScheduled(): Promise<ScheduledHandler> {
  importCounter += 1
  const mod = await import(`../../main?cb=${Date.now()}-${importCounter}`)
  return mod.scheduled as ScheduledHandler
}

const executionCtx = {
  waitUntil,
  passThroughOnException: () => {},
} as unknown as ExecutionContext

beforeEach(async () => {
  mediaDelete.mockClear()
  mediaPut.mockClear()
  waitUntil.mockClear()
  harness = await createRealD1()
  const envWithDb = workerEnv as unknown as { DB: D1Database }
  envWithDb.DB = harness.db
})

async function seedExpiringSource() {
  const db = createDb(harness.db)
  await db.insert(aiImportBatches).values({
    id: 'c1p-batch',
    tenantId: 'tenant-c1p',
    createdByUserId: 'u1',
    status: 'ready_for_review',
    intent: 'import copy',
    sourceCount: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  await db.insert(aiImportSources).values({
    id: 'c1p-source',
    batchId: 'c1p-batch',
    tenantId: 'tenant-c1p',
    kind: 'file',
    filename: 'spec.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1024,
    r2ObjectKey: 'tenant-c1p/uploads/c1p-source/spec.pdf',
    extractionStatus: 'ready',
    extractedText: 'payload the retention promise covers',
    expiresAt: '2026-01-08T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  })
  return db
}

describe('ai_import_purge dispatch plan (c1 item 6)', () => {
  it('names the purge sweep and binds it to exactly one cron slot', () => {
    expect(SWEEP_NAMES).toContain('ai_import_purge')
    const slots = Object.entries(CRON_SWEEPS).filter((entry) => entry[1].includes('ai_import_purge'))
    expect(slots.map((entry) => entry[0])).toEqual(['*/5 * * * *'])
    // Outside the daily window the single trigger runs the frequent sweeps.
    expect(sweepsForCron('*/5 * * * *', Date.UTC(2026, 0, 1, 12, 0))).toEqual({
      sweeps: [
        'schedule_intents',
        'webhook_outbox',
        'asset_gc',
        'ai_import_purge',
        'rag_reindex',
      ],
      known: true,
    })
  })

  it('still covers every sweep exactly once and fans an unknown cron out to all of them', () => {
    const planned = Object.values(CRON_SWEEPS).flat()
    expect([...planned].sort()).toEqual([...SWEEP_NAMES].sort())
    const fallback = sweepsForCron('0 2 * * *')
    expect(fallback.known).toBe(false)
    expect([...fallback.sweeps]).toEqual([...SWEEP_NAMES])
  })
})

describe('ai_import_purge runs from worker.scheduled', () => {
  it('deletes the R2 object and stamps the ledger when the 5-minute trigger fires', async () => {
    const db = await seedExpiringSource()
    const scheduled = await getScheduled()

    await scheduled({ cron: '*/5 * * * *', scheduledTime: Date.UTC(2026, 0, 1, 12, 0) }, workerEnv, executionCtx)

    expect(mediaDelete).toHaveBeenCalledWith('tenant-c1p/uploads/c1p-source/spec.pdf')
    // The sweep is handed to the execution context (the asset_gc shape) so a truncated
    // invocation cannot leave retention work unobserved.
    expect(waitUntil).toHaveBeenCalled()
    const [row] = await db
      .select({
        purgedAt: aiImportSources.purgedAt,
        extractedText: aiImportSources.extractedText,
        audit: aiImportSources.purgeAuditJson,
      })
      .from(aiImportSources)
      .where(eq(aiImportSources.id, 'c1p-source'))
    expect(row?.purgedAt).not.toBeNull()
    expect(row?.extractedText).toBeNull()
    expect(row?.audit).toMatchObject({ reason: 'retention_window_elapsed', r2KeyDeleted: true })
  })

  it('still purges via the unknown-cron fallback (legacy configs recover everything)', async () => {
    const db = await seedExpiringSource()
    const scheduled = await getScheduled()

    await scheduled({ cron: '0 2 * * *' }, workerEnv, executionCtx)

    expect(mediaDelete).toHaveBeenCalledWith('tenant-c1p/uploads/c1p-source/spec.pdf')
    const [row] = await db
      .select({ purgedAt: aiImportSources.purgedAt })
      .from(aiImportSources)
      .where(eq(aiImportSources.id, 'c1p-source'))
    expect(row?.purgedAt).not.toBeNull()
  })
})
