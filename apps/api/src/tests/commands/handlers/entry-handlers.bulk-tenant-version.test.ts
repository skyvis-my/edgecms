/**
 * r3-bulk-write-tenant: the bulk/AI snapshot writer must stamp the tenant scope
 * and must not silently overwrite a concurrent save.
 *
 * LIVE defects under test (files/lines at HEAD e537add):
 *  B1  src/commands/handlers/entry-handlers.ts bulkUpdate batch inserted into
 *      `entry_versions` WITHOUT `tenantId`, while entries.service.ts (update
 *      batch + restore) and versioning.service.ts:362,:444 set it. The history
 *      reader projects the column (versioning.service.ts:133) but only filters on
 *      entryId (:128,:139), so API consumers got `tenantId: null` for every
 *      bulk/AI-written row while migration-0033 convergence rows report
 *      'global' (drizzle/migrations/0033_tenant_columns_backfill.sql:106).
 *  B2  the bulk UPDATE leg computed `row.version + 1` in JS from the prefetched
 *      read and carried no predicate on that version (`where(eq(entries.id,
 *      row.id))`), so a single-entry save landing between the findByIds prefetch
 *      and db.batch was overwritten (lost update) and both writers labeled the
 *      SAME snapshot version; the resulting unique-index violation was swallowed
 *      by the "sequential fallback".
 *
 * Tests run the real handler against the real-SQL D1 harness so the UNIQUE index,
 * RETURNING, sqlite `+ 1` and batch semantics are the production ones. The
 * concurrent save is a genuine interleaving: the interfering write is committed
 * between the prefetch and the batch dispatch (first db.batch call), never mocked
 * away.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { versioningService } from '@/versioning/versioning.service'
import { createRealD1, type RealD1Harness } from '../../../../test-utils/real-d1'
import { handleBulkUpdate } from '../../../commands/handlers/entry-handlers'
import type { CommandContext } from '../../../commands/engine'

const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'
// Seeded history rows carry a recent createdAt so retention's age policy
// (90d, src/versioning/retention.service.ts:77-81) never prunes rows the
// assertions below depend on.
const RECENT = new Date().toISOString()

let harness: RealD1Harness
let db: Database

async function seedEntry(id: string, version = 1, snapshotData = { title: `seed-${id}` }) {
  await db.insert(entries).values({
    id,
    collectionId: 'c1',
    slug: `post-${id}`,
    status: 'draft',
    data: snapshotData,
    version,
    createdAt: NOW,
    updatedAt: NOW,
    tenantId: TENANT,
  })
  await db.insert(entryVersions).values({
    id: `snap-${id}-v${version}`,
    entryId: id,
    tenantId: TENANT,
    version,
    data: snapshotData,
    createdBy: 'u-seed',
    createdAt: RECENT,
  })
}

async function readEntry(id: string) {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

async function snapshotsOf(entryId: string) {
  return db
    .select({
      id: entryVersions.id,
      version: entryVersions.version,
      tenantId: entryVersions.tenantId,
      data: entryVersions.data,
    })
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
    .orderBy(desc(entryVersions.version))
}

/** Raw column read: proves what a tenant predicate would see. */
async function rawTenantIds(entryId: string) {
  const result = await harness.execute(
    `SELECT version, tenant_id FROM entry_versions WHERE entryId = ?1 ORDER BY version DESC`,
    [entryId]
  )
  return result.rows.map((row) => ({ version: Number(row[0]), tenantId: row[1] }))
}

async function duplicateSnapshotKeys() {
  const result = await harness.execute(
    `SELECT entryId, version, COUNT(*) AS c FROM entry_versions GROUP BY entryId, version HAVING c > 1`
  )
  return result.rows
}

interface Stats {
  batchCalls: number
}

/**
 * Pass-through wrapper that counts db.batch() calls and can run an interfering
 * committed write immediately BEFORE the first batch dispatch — the exact window
 * between the handler's prefetch and its write.
 */
function instrument(
  base: Database,
  interfere?: () => Promise<void>
): { db: Database; stats: Stats; deferred: Promise<unknown>[] } {
  const stats: Stats = { batchCalls: 0 }
  const deferred: Promise<unknown>[] = []
  let fired = false
  const wrapper = new Proxy(base as object, {
    get(target, prop) {
      if (prop === 'batch') {
        return async (statements: unknown[]) => {
          stats.batchCalls += 1
          if (interfere && !fired) {
            fired = true
            await interfere()
          }
          return (base as unknown as { batch: (s: unknown[]) => Promise<unknown> }).batch(
            statements
          )
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
  return { db: wrapper, stats, deferred }
}

function makeCtx(
  base: Database,
  interfere?: () => Promise<void>
): { ctx: CommandContext; stats: Stats; deferred: Promise<unknown>[] } {
  const { db: wrapped, stats, deferred } = instrument(base, interfere)
  return {
    ctx: {
      db: wrapped,
      actor: { userId: 'u1', source: 'ai' },
      tenantScope: TENANT,
      waitUntil: (promise: Promise<unknown>) => {
        deferred.push(promise.catch(() => undefined))
      },
    } as CommandContext,
    stats,
    deferred,
  }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await db.insert(collections).values({
    id: 'c1',
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
})

afterEach(() => {
  harness?.close()
})

describe('handleBulkUpdate snapshot tenancy (real D1)', () => {
  it('B1 stamps tenantId on every bulk-written entry_versions row and the history API never returns tenantId null', async () => {
    await seedEntry('e1')
    const { ctx, deferred } = makeCtx(db)

    const result = await handleBulkUpdate(ctx, {
      entryIds: ['e1'],
      updates: { data: { reviewed: true } },
    })
    await Promise.all(deferred)

    expect(result.success).toBe(true)

    // Storage level: the row the handler inserted carries the scope.
    const stored = await rawTenantIds('e1')
    expect(stored.map((s) => s.tenantId)).toEqual([TENANT, TENANT])

    // API level: versioning.service.ts:112 projects this column to callers.
    const list = await versioningService.listVersions(db, 'e1', {}, TENANT)
    expect(list.success).toBe(true)
    if (list.success) {
      expect(list.data.versions.map((v) => v.version)).toEqual([2, 1])
      expect(list.data.versions.every((v) => v.tenantId === TENANT)).toBe(true)
    }
  })

  it('B1 keeps the snapshot tenant consistent with the entry row when the scope is the only signal', async () => {
    // Entry row never backfilled (tenant_id NULL) but read through a tenant
    // scope: the snapshot must record the scope, not NULL and not 'global'.
    await db.insert(entries).values({
      id: 'e-null',
      collectionId: 'c1',
      slug: 'post-null',
      status: 'draft',
      data: { title: 'legacy' },
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
      tenantId: null,
    })
    const { ctx, deferred } = makeCtx(db)

    const result = await handleBulkUpdate(ctx, {
      entryIds: ['e-null'],
      updates: { data: { reviewed: true } },
    })
    await Promise.all(deferred)

    expect(result.success).toBe(true)
    await expect(rawTenantIds('e-null')).resolves.toEqual([{ version: 2, tenantId: TENANT }])
  })

  it('B3 snapshotTenantId resolves scope over the row and never yields null', async () => {
    const { snapshotTenantId } = await import('@/versioning/versioning.service')
    expect(snapshotTenantId(TENANT, { tenantId: 'other' })).toBe(TENANT)
    expect(snapshotTenantId(undefined, { tenantId: 't9' })).toBe('t9')
    expect(snapshotTenantId(undefined, undefined)).toBe('global')
    expect(snapshotTenantId(null, { tenantId: null })).toBe('global')
  })
})

describe('handleBulkUpdate optimistic concurrency (real D1)', () => {
  it('B2 a concurrent save between prefetch and write yields VERSION_CONFLICT, not a lost update or a duplicate version', async () => {
    await seedEntry('e1')
    await seedEntry('e2')

    // Interleaving: another writer commits e1 (version 1 -> 2, new payload)
    // after handleBulkUpdate prefetched both rows and immediately before the
    // chunk's batch is dispatched.
    const { ctx, stats, deferred } = makeCtx(db, async () => {
      await harness.execute(
        `UPDATE entries SET version = version + 1, data = ?1 WHERE id = 'e1'`,
        [JSON.stringify({ title: 'winner' })]
      )
    })

    const result = await handleBulkUpdate(ctx, {
      entryIds: ['e1', 'e2'],
      updates: { data: { reviewed: true } },
    })
    await Promise.all(deferred)

    // Pre-fix: both entries "succeed" because the UPDATE has no version
    // predicate, so the stale write silently replaces the committed one.
    expect(result.success).toBe(true)
    expect(result.data?.totalUpdated).toBe(1)
    expect(result.data?.totalFailed).toBe(1)
    expect((result.data?.errors as Array<{ entryId: string; error: { code: string } }>)?.[0]).toEqual({
      entryId: 'e1',
      error: expect.objectContaining({ code: 'VERSION_CONFLICT' }),
    })

    // The concurrent writer's row survives untouched.
    const e1 = await readEntry('e1')
    expect(e1?.version).toBe(2)
    expect(e1?.data).toEqual({ title: 'winner' })

    // No orphan snapshot: the loser must not leave a history row describing a
    // payload that was never written to the entry.
    const e1Snaps = await snapshotsOf('e1')
    expect(e1Snaps.map((s) => s.version)).toEqual([1])

    // The uncontended entry still batches normally (one roundtrip for the
    // chunk, no sequential-fallback re-write: version 2, not 3).
    const e2 = await readEntry('e2')
    expect(stats.batchCalls).toBe(1)
    expect(e2?.version).toBe(2)
    expect(e2?.data).toEqual({ reviewed: true })
    const e2Snaps = await snapshotsOf('e2')
    expect(e2Snaps.map((s) => s.version)).toEqual([2, 1])
    expect(e2Snaps[0]?.tenantId).toBe(TENANT)

    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })

  it('B2 consecutive bulk calls still bump the version exactly once each', async () => {
    await seedEntry('e1')
    const first = makeCtx(db)
    const second = makeCtx(db)

    const r1 = await handleBulkUpdate(first.ctx, {
      entryIds: ['e1'],
      updates: { data: { round: 1 } },
    })
    await Promise.all(first.deferred)
    const r2 = await handleBulkUpdate(second.ctx, {
      entryIds: ['e1'],
      updates: { data: { round: 2 } },
    })
    await Promise.all(second.deferred)

    expect(r1.data?.totalUpdated).toBe(1)
    expect(r2.data?.totalUpdated).toBe(1)
    expect(first.stats.batchCalls).toBe(1)
    expect(second.stats.batchCalls).toBe(1)

    const entry = await readEntry('e1')
    expect(entry?.version).toBe(3)
    const rows = await snapshotsOf('e1')
    expect(rows.map((r) => r.version)).toEqual([3, 2, 1])
    expect(rows.map((r) => r.tenantId)).toEqual([TENANT, TENANT, TENANT])
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })

  it('B2 a repeated entry id updates that entry exactly once instead of double-bumping or self-conflicting', async () => {
    await seedEntry('e1')
    const { ctx, stats, deferred } = makeCtx(db)

    const result = await handleBulkUpdate(ctx, {
      entryIds: ['e1', 'e1'],
      updates: { data: { reviewed: true } },
    })
    await Promise.all(deferred)

    expect(result.success).toBe(true)
    expect(result.data?.totalUpdated).toBe(1)
    expect(result.data?.totalFailed).toBe(0)
    // Pre-fix the second leg collided on (entryId, version), the chunk threw and
    // the fallback re-saved through the service: version 3 and a second bump.
    expect(stats.batchCalls).toBe(1)
    const entry = await readEntry('e1')
    expect(entry?.version).toBe(2)
    const rows = await snapshotsOf('e1')
    expect(rows.map((r) => r.version)).toEqual([2, 1])
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })

  it('B4 guard: history reads stay tenant-contained through the tenant-checked entry lookup', async () => {
    await seedEntry('e1')
    const { ctx, deferred } = makeCtx(db)
    await handleBulkUpdate(ctx, { entryIds: ['e1'], updates: { data: { reviewed: true } } })
    await Promise.all(deferred)

    // The listing/diff readers filter on entryId only; the entry exists for the
    // caller's tenant only when findEntryById resolves it (versioning.service.ts
    // listVersions/getVersion entry guard -> entries.repository.ts findById,
    // fail-closed inner join on collections.tenant_id). A foreign tenant therefore
    // sees nothing, and an unscoped caller throws rather than reading across.
    const foreign = await versioningService.listVersions(db, 'e1', {}, 't2')
    expect(foreign.success).toBe(false)
    if (!foreign.success) expect(foreign.error.code).toBe('NOT_FOUND')
    const foreignVersion = await versioningService.getVersion(db, 'e1', 'snap-e1-v1', 't2')
    expect(foreignVersion.success).toBe(false)
    expect(await readEntry('e1')).toBeDefined()
  })
})
