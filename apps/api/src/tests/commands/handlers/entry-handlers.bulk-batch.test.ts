/**
 * R2-SNAP-BATCH: the bulk/AI update path must actually take its batched
 * statement, not silently degrade to N sequential writes.
 *
 * handleBulkUpdate (src/commands/handlers/entry-handlers.ts:278-299) chunks its
 * targets and issues, per entry, an UPDATE leg that sets
 * `version = row.version + 1` plus an entry_versions INSERT leg. The INSERT leg
 * labeled the snapshot with the PRE-update version while the UPDATE leg advanced
 * the row. Both other snapshot writers label with the version the entry row
 * ENDS UP at:
 *   - entries.service.ts:978-990 reads the written version back from the row and
 *     pairs it with `input.data ?? existing.data`
 *   - versioning.service.ts:316,342 uses `entry.version + 1` with the restored data
 * Because `entry_versions_entry_version_unique`
 * (src/database/schema/entries.schema.ts:83, created by
 * drizzle/migrations/0001_*.sql) is on (entry_id, version) and every entry that
 * has been saved once already carries a snapshot at its CURRENT version, the
 * chunk threw `UNIQUE constraint failed: entry_versions.entryId,
 * entry_versions.version` on the first row, the handler's `catch` swallowed it,
 * and the whole chunk fell back to sequential entriesService.update calls —
 * which then bumped the version a SECOND time (batch UPDATE leg is not atomic
 * against the INSERT leg, so it had already committed).
 *
 * These tests run the real handler against the real-SQL D1 harness
 * (apps/api/test-utils/real-d1.ts applies the actual migrations), so the UNIQUE
 * index, RETURNING and batch semantics are the production ones.
 *
 * Fallback detection is STRUCTURAL, not a log spy:
 *   - a pass-through Proxy counts `db.batch()` calls on the real Drizzle db.
 *     Batch-only = one call per 25-entry chunk. If the fallback ran, each
 *     entriesService.update adds its own batch call, so the count is >= 1 + N.
 *   - `ctx.cachedEntry` is assigned only inside the batch path
 *     (entry-handlers.ts:312 `if (idx === 0) ctx.cachedEntry = updated`); the
 *     fallback branch never touches it.
 *   - row read-backs: a fallback bump shows up as version 3 (or 4) instead of 2.
 * Nothing asserts on a stub's recorded calls.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../../test-utils/real-d1'
import { handleBulkUpdate } from '../../../commands/handlers/entry-handlers'
import type { CommandContext } from '../../../commands/engine'

const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'
// retentionService.enforceRetention runs (detached) after each bulk update and
// prunes snapshots older than DEFAULT_RETENTION_CONFIG.maxAgeDays (90d,
// src/versioning/retention.service.ts:79-82), so seeded history rows carry a
// recent createdAt: otherwise the age policy — not the behaviour under test —
// decides how many snapshot rows survive.
const RECENT = new Date().toISOString()

let harness: RealD1Harness
let db: Database

async function seedEntry(
  id: string,
  version = 1,
  snapshotData = { title: `seed-${id}` },
  withSnapshot = true
) {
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
  if (!withSnapshot) return
  // The state a previously saved entry is in: a snapshot row labeled with the
  // version the entry row currently carries.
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

interface BatchStats {
  batchCalls: number
  batchStatementCounts: number[]
}

/**
 * Pass-through wrapper around the REAL Drizzle db that only counts db.batch()
 * invocations; every other member is the production object (bound to it).
 */
function instrumentBatch(base: Database): { db: Database; stats: BatchStats } {
  const stats: BatchStats = { batchCalls: 0, batchStatementCounts: [] }
  const wrapper = new Proxy(base as object, {
    get(target, prop) {
      if (prop === 'batch') {
        return (statements: unknown[]) => {
          stats.batchCalls += 1
          stats.batchStatementCounts.push(statements.length)
          return (base as unknown as { batch: (s: unknown[]) => Promise<unknown> }).batch(
            statements
          )
        }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
  return { db: wrapper, stats }
}

function makeCtx(base: Database): { ctx: CommandContext; stats: BatchStats } {
  const { db: wrapped, stats } = instrumentBatch(base)
  return {
    ctx: {
      db: wrapped,
      actor: { userId: 'u1', source: 'ai' },
      tenantScope: TENANT,
      waitUntil: (promise: Promise<unknown>) => {
        // Await deferred retention inline so read-backs are deterministic.
        void promise.catch(() => undefined)
      },
    } as CommandContext,
    stats,
  }
}

async function snapshotsOf(entryId: string) {
  return db
    .select({
      version: entryVersions.version,
      data: entryVersions.data,
      createdBy: entryVersions.createdBy,
    })
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
    .orderBy(desc(entryVersions.version))
}

async function readEntry(id: string) {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

/** (entryId, version) pairs stored more than once — must always stay empty. */
async function duplicateSnapshotKeys() {
  const result = await harness.execute(
    `SELECT entryId, version, COUNT(*) AS c FROM entry_versions GROUP BY entryId, version HAVING c > 1`
  )
  return result.rows
}

/** Snapshot rows written by the handler under test (excludes the seeded v1 row). */
async function snapshotCountAtOrAbove(version: number) {
  const result = await harness.execute(
    `SELECT COUNT(*) AS c FROM entry_versions WHERE version >= ?1`,
    [version]
  )
  return Number(result.rows[0]?.[0] ?? 0)
}

describe('handleBulkUpdate batched snapshot writes (real D1)', () => {
  it('writes one snapshot per entry at the POST-update version, without violating the unique index and without falling back', async () => {
    await seedEntry('e1')
    await seedEntry('e2')
    await seedEntry('e3')
    const { ctx, stats } = makeCtx(db)

    const result = await handleBulkUpdate(ctx, {
      entryIds: ['e1', 'e2', 'e3'],
      updates: { data: { reviewed: true } },
    })

    expect(result.success).toBe(true)
    expect(result.data?.totalUpdated).toBe(3)
    expect(result.data?.totalFailed).toBe(0)

    // STRUCTURAL proof the batch path ran: one db.batch() for the chunk holding
    // 2 statements per entry, and ctx.cachedEntry — assigned only inside the
    // batch branch (entry-handlers.ts:312) — is populated from the batch's
    // RETURNING row.
    expect(stats.batchCalls).toBe(1)
    expect(stats.batchStatementCounts).toEqual([6])
    expect(ctx.cachedEntry).toBeDefined()

    for (const id of ['e1', 'e2', 'e3']) {
      const entry = await readEntry(id)
      // Buggy state: the batch UPDATE leg commits (1 -> 2), the snapshot leg
      // throws, the fallback updates again -> version 3.
      expect(entry?.version).toBe(2)
      expect(entry?.data).toEqual({ reviewed: true })
      const rows = await snapshotsOf(id)
      // Exactly ONE snapshot per version: the pre-save history row (v1) plus the
      // new row (v2) carrying the payload the entry actually ended up with.
      expect(rows.map((r) => r.version)).toEqual([2, 1])
      expect(rows[0]?.data).toEqual({ reviewed: true })
      expect(rows[0]?.createdBy).toBe('u1')
    }
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })

  it('batches a 30-entry update into 2 roundtrips: 30 updates, exactly one new snapshot per entry, no duplicate keys', async () => {
    const ids: string[] = []
    for (let i = 0; i < 30; i += 1) {
      const id = `e${i}`
      ids.push(id)
      await seedEntry(id, 1, { title: `seed-${id}` })
    }
    const { ctx, stats } = makeCtx(db)

    const result = await handleBulkUpdate(ctx, {
      entryIds: ids,
      updates: { data: { batched: true } },
    })

    expect(result.success).toBe(true)
    // Not 60: every entry is updated exactly once (a fallback re-update would
    // double-count because the batch UPDATE leg already committed).
    expect(result.data?.totalUpdated).toBe(30)
    expect(result.data?.totalFailed).toBe(0)

    // CHUNK_ENTRIES = 25 -> exactly two batched roundtrips, never 32.
    expect(stats.batchCalls).toBe(2)
    expect(stats.batchStatementCounts).toEqual([50, 10])
    expect(ctx.cachedEntry).toBeDefined()

    for (const id of ids) {
      const entry = await readEntry(id)
      const rows = await snapshotsOf(id)
      expect(entry?.version).toBe(2)
      const versions = rows.map((r) => r.version)
      // No duplicated version number, and exactly one snapshot written by this
      // update (version 2) on top of the seeded history row (version 1).
      expect(new Set(versions).size).toBe(versions.length)
      expect(versions).toEqual([2, 1])
      expect(rows.some((r) => r.version === entry?.version)).toBe(true)
      expect(rows.find((r) => r.version === entry?.version)?.data).toEqual({ batched: true })
    }
    // Exactly one new snapshot row per entry.
    await expect(snapshotCountAtOrAbove(2)).resolves.toBe(30)
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })

  it('repeated bulk updates on the same entry stay collision-free, monotonic and single-bump', async () => {
    await seedEntry('e1')
    const first = makeCtx(db)
    const second = makeCtx(db)

    const r1 = await handleBulkUpdate(first.ctx, {
      entryIds: ['e1'],
      updates: { data: { round: 1 } },
    })
    const r2 = await handleBulkUpdate(second.ctx, {
      entryIds: ['e1'],
      updates: { data: { round: 2 } },
    })

    expect(r1.data?.totalUpdated).toBe(1)
    expect(r2.data?.totalUpdated).toBe(1)
    // Each call stays on the batched path (one db.batch per call).
    expect(first.stats.batchCalls).toBe(1)
    expect(second.stats.batchCalls).toBe(1)
    expect(first.ctx.cachedEntry).toBeDefined()
    expect(second.ctx.cachedEntry).toBeDefined()

    const entry = await readEntry('e1')
    // Not 4: each bulk update bumps the version exactly once.
    expect(entry?.version).toBe(3)
    const rows = await snapshotsOf('e1')
    expect(rows.map((r) => r.version)).toEqual([3, 2, 1])
    expect(rows[0]?.data).toEqual({ round: 2 })
    expect(rows[1]?.data).toEqual({ round: 1 })
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })

  it('labels the snapshot with the post-update version and payload for an entry that has no prior snapshot', async () => {
    // Freshly created entries carry NO history row (entries.service.create does
    // not snapshot), so the pre-update label does NOT collide: the batch
    // succeeds and silently stores the OLD payload under the OLD version while
    // the entry row sits at version + 1. This case isolates the label/data
    // correctness of the snapshot leg from the unique-index collision above.
    await seedEntry('fresh-1', 1, { title: 'untouched' }, false)
    const { ctx, stats } = makeCtx(db)

    const result = await handleBulkUpdate(ctx, {
      entryIds: ['fresh-1'],
      updates: { data: { reviewed: true } },
    })

    expect(result.success).toBe(true)
    expect(result.data?.totalUpdated).toBe(1)
    expect(stats.batchCalls).toBe(1)
    expect(ctx.cachedEntry).toBeDefined()

    const entry = await readEntry('fresh-1')
    expect(entry?.version).toBe(2)
    const rows = await snapshotsOf('fresh-1')
    // Exactly one snapshot, at the version the entry ended on, holding the
    // payload the entry actually carries.
    expect(rows.map((r) => r.version)).toEqual([2])
    expect(rows[0]?.data).toEqual({ reviewed: true })
    await expect(duplicateSnapshotKeys()).resolves.toEqual([])
  })
})
