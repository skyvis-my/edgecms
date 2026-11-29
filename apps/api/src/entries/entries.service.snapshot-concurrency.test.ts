/**
 * DEFECT 1 regression: entry version snapshots must stay collision-free under
 * concurrent saves.
 *
 * Round 1 (commit 3e8b1f3) started labeling the snapshot row with the POST-UPDATE
 * version (`existing.version + 1`). Because `optimisticVersion` is optional on
 * PUT /api/admin/entries/:entryId (entries.controller.ts) and the CAS-less branch
 * has no version predicate, two overlapping saves both computed the same
 * `newVersion` and both tried to insert `(entryId, version)` — violating the real
 * `entry_versions_entry_version_unique` index that migration 0001 creates. The
 * rejected batch was then either mapped to a bogus DUPLICATE_SLUG or re-thrown as
 * a 500, and the snapshot written by a partially-applied batch was never cleaned up.
 *
 * These tests run the real service against the real-SQL D1 harness
 * (apps/api/test-utils/real-d1.ts applies the actual migrations), so the UNIQUE
 * index, RETURNING and batch semantics are the production ones. Assertions read
 * rows back out of SQLite — never a mock's recorded calls.
 *
 * Contract preserved (docs/public/commands.md:67, entries.controller.cas.test.ts:84):
 * "Without optimisticVersion the last write wins" — a CAS-less save must not turn
 * into a conflict; a save that DOES pass optimisticVersion must still 409.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { entriesService } from './entries.service'

const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

async function seed() {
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
  await db.insert(collections).values({
    id: 'c2',
    tenantId: TENANT,
    name: 'Pages',
    slug: 'pages',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await db.insert(entries).values([
    {
      id: 'e1',
      collectionId: 'c1',
      slug: 'hello',
      status: 'draft',
      data: { title: 'seed' },
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
      tenantId: TENANT,
    },
    {
      id: 'e2',
      collectionId: 'c1',
      slug: 'taken',
      status: 'draft',
      data: { title: 'other' },
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
      tenantId: TENANT,
    },
  ])
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seed()
})

afterEach(() => {
  harness?.close()
})

/** Snapshot rows as actually stored (real SQLite read-back). */
async function snapshots(entryId = 'e1') {
  return db
    .select({
      id: entryVersions.id,
      version: entryVersions.version,
      data: entryVersions.data,
    })
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
    .orderBy(desc(entryVersions.version))
}

/** (entryId, version) pairs that appear more than once — must always be empty. */
async function duplicateSnapshotKeys(entryId = 'e1') {
  const result = await harness.execute(
    `SELECT version, COUNT(*) AS c FROM entry_versions WHERE entryId = ?1 GROUP BY version HAVING c > 1`,
    [entryId]
  )
  return result.rows
}

async function readEntry(id = 'e1') {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

/** Run a service call, capturing a thrown error instead of failing the test early. */
async function capture<T>(p: Promise<T>): Promise<{ threw: unknown; value: T | undefined }> {
  try {
    return { threw: undefined, value: await p }
  } catch (err) {
    return { threw: err, value: undefined }
  }
}

describe('concurrent CAS-less updates (real D1)', () => {
  it('two overlapping saves both succeed, write distinct snapshot versions, and never violate the unique index', async () => {
    const [settleA, settleB] = await Promise.all([
      capture(
        entriesService.update(db, 'e1', { data: { title: 'writer-A' } }, 'u1', undefined, TENANT)
      ),
      capture(
        entriesService.update(db, 'e1', { data: { title: 'writer-B' } }, 'u2', undefined, TENANT)
      ),
    ])

    // (b) no 500: neither call may throw.
    expect(settleA.threw).toBeUndefined()
    expect(settleB.threw).toBeUndefined()

    // Documented contract: without optimisticVersion the last write wins, so both
    // saves are accepted — a version collision is not surfaced as an error.
    expect(settleA.value?.success).toBe(true)
    expect(settleB.value?.success).toBe(true)

    // (a) no duplicate (entryId, version) row.
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])

    const rows = await snapshots()
    const versions = rows.map((r) => r.version)
    // Both writes recorded, each under its own version number.
    expect(new Set(versions).size).toBe(versions.length)
    expect(versions.length).toBe(2)

    // Retention/rollback invariant: exactly one snapshot describes the CURRENT
    // entry state, and no snapshot sits ahead of the entry's version.
    const entry = await readEntry()
    const currentVersion = entry?.version ?? -1
    expect(Math.max(...versions)).toBe(currentVersion)
    expect(rows.some((r) => r.version === currentVersion)).toBe(true)
    expect(versions.every((v) => v <= currentVersion)).toBe(true)
    // The winner's payload is the one stored on the entry row.
    const currentSnapshot = rows.find((r) => r.version === currentVersion)
    expect(currentSnapshot?.data).toEqual(entry?.data)
  })

  it('snapshot version comes from the row the database wrote, not the stale in-memory read', async () => {
    // Simulate the state a concurrent writer leaves behind: a snapshot already
    // exists at the version the stale read is about to compute, while the entry
    // row itself is still one version behind.
    await db.insert(entryVersions).values({
      id: 'snap-ahead',
      entryId: 'e1',
      tenantId: TENANT,
      version: 2,
      data: { title: 'other-writer' },
      createdBy: 'u9',
      createdAt: NOW,
    })

    const settled = await capture(
      entriesService.update(db, 'e1', { data: { title: 'mine' } }, 'u1', undefined, TENANT)
    )
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(true)

    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
    const entry = await readEntry()
    const rows = await snapshots()
    // The retention guard invariant must hold for the state we just wrote:
    // there is a version row matching entry.version.
    expect(rows.some((r) => r.version === entry?.version)).toBe(true)
  })

  it('a rejected batch leaves no orphaned snapshot row (non-atomic D1 batch)', async () => {
    // Cloudflare D1 cannot make db.batch() atomic (the code comment in
    // entries.service.ts concedes this). Drive the same statements through a
    // driver that (1) injects a real race between the service's slug pre-check
    // and its write, and (2) runs the batched statements one at a time so the
    // snapshot insert still lands after the entry update fails.
    const before = await snapshots()
    const racingDb = Object.create(db) as Database
    racingDb.batch = (async (queries: Array<{ execute: () => Promise<unknown> }>) => {
      await db.insert(entries).values({
        id: 'e3',
        collectionId: 'c1',
        slug: 'raced',
        status: 'draft',
        data: { title: 'squatter' },
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
        tenantId: TENANT,
      })
      const results: unknown[] = []
      let firstError: unknown
      for (const query of queries) {
        try {
          results.push(await query.execute())
        } catch (err) {
          firstError ??= err
          results.push({ results: [] })
        }
      }
      if (firstError) throw firstError
      return results
    }) as unknown as Database['batch']

    const settled = await capture(
      entriesService.update(racingDb, 'e1', { slug: 'raced' }, 'u1', undefined, TENANT)
    )

    // Slug conflict is reported as a conflict, not an unhandled error.
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(false)
    if (!settled.value?.success) expect(settled.value?.error.code).toBe('DUPLICATE_SLUG')

    const after = await snapshots()
    // (c) no orphan: the failed update added no snapshot row.
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id))
    expect(after.map((r) => r.version).sort()).toEqual(before.map((r) => r.version).sort())
    // The failed write left the entry row itself untouched.
    const entry = await readEntry()
    expect(entry?.slug).toBe('hello')
    expect(entry?.version).toBe(1)
  })

  it('callers that DO pass optimisticVersion still get VERSION_CONFLICT and no orphan snapshot', async () => {
    const before = await snapshots()
    const settled = await capture(
      entriesService.update(db, 'e1', { data: { title: 'stale' } }, 'u1', 99, TENANT)
    )
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(false)
    if (!settled.value?.success) {
      expect(settled.value?.error.code).toBe('VERSION_CONFLICT')
    }
    const after = await snapshots()
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id))
    const entry = await readEntry()
    expect(entry?.version).toBe(1)
    expect(entry?.data).toEqual({ title: 'seed' })
  })

  it('a matching optimisticVersion still bumps exactly one version and snapshots the written state', async () => {
    const result = await entriesService.update(
      db,
      'e1',
      { data: { title: 'cas-write' } },
      'u1',
      1,
      TENANT
    )
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.version).toBe(2)
    const rows = await snapshots()
    expect(rows.map((r) => r.version)).toEqual([2])
    expect(rows[0]?.data).toEqual({ title: 'cas-write' })
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })
})

describe('sequential path (driver without batch support)', () => {
  it('labels the snapshot with the version the repository actually wrote', async () => {
    // Shadowing batch() takes the sequential fallback that mock/in-memory
    // drivers use, while the SQL itself still runs on real SQLite.
    const noBatchDb = Object.create(db) as Database
    noBatchDb.batch = undefined as unknown as Database['batch']

    const result = await entriesService.update(
      noBatchDb,
      'e1',
      { data: { title: 'sequential-write' } },
      'u1',
      undefined,
      TENANT
    )
    expect(result.success).toBe(true)
    const rows = await snapshots()
    const entry = await readEntry()
    const currentVersion = entry?.version ?? -1
    expect(currentVersion).toBe(2)
    expect(rows.map((r) => r.version)).toEqual([currentVersion])
    expect(rows[0]?.data).toEqual({ title: 'sequential-write' })
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })
})

/** Guard: the schema invariant the tests rely on really exists in the DB. */
describe('harness sanity', () => {
  it('entry_versions really enforces (entryId, version) uniqueness', async () => {
    await db.insert(entryVersions).values({
      id: 'snap-x',
      entryId: 'e1',
      tenantId: TENANT,
      version: 2,
      data: {},
      createdBy: null,
      createdAt: NOW,
    })
    const duplicate = await capture(
      db.insert(entryVersions).values({
        id: 'snap-y',
        entryId: 'e1',
        tenantId: TENANT,
        version: 2,
        data: {},
        createdBy: null,
        createdAt: NOW,
      })
    )
    expect(duplicate.threw).toBeInstanceOf(Error)
    expect(String((duplicate.threw as Error)?.message)).toMatch(/entry_versions/i)
  })
})
