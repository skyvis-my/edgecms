/**
 * R3 lane r3-entries-snapshot — defects D3 + D4.
 *
 * D3: the batch path derives the snapshot VERSION from the committed row (:978) but pairs it
 * with `input.data ?? existing.data` (:986) — this request's JS payload, not the row's
 * contents. Under an interleaving where another writer lands between the two batch legs, the
 * version row claims a payload the entry never carried at that version. The `onConflictDoNothing`
 * (:990) + warn-only skip (:1015-1024) then leaves a superseded state with no snapshot at all.
 *
 * D4: `create()` writes no version-1 row, so an entry's original state has no snapshot and
 * `entries.version` sits ahead of every version row — the exact state retention's fail-closed
 * guard was written for (retention.service.ts:12-19).
 *
 * HARNESS LIMIT (see receipt): apps/api/test-utils/real-d1.ts:247-251 wraps batch() in
 * BEGIN/COMMIT and :205-209 opens libsql in 'write' mode, so the harness batch is atomic and
 * serialised — STRONGER than production D1, which is neither. The harness therefore cannot
 * interleave two writers *inside one batch*. D3a is driven through a serialised-batch stub that
 * injects the second write between the legs (the same technique the pre-existing
 * entries.service.snapshot-concurrency.test.ts:199-250 uses); D3b and D4 are real-harness only.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { desc, eq, sql } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { entriesService } from './entries.service'

/** drizzle-orm/table.utils.js: tables carry their SQL name under this symbol. */
function tableName(table: unknown): string {
  return String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')] ?? '')
}

const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

async function seed() {
  await db.insert(collections).values({
    id: 'c1', tenantId: TENANT, name: 'Posts', slug: 'posts', fields: [],
    supportedLocales: ['en'], createdAt: NOW, updatedAt: NOW,
  })
  await db.insert(entries).values({
    id: 'e1', collectionId: 'c1', slug: 'hello', status: 'draft', data: { title: 'seed' },
    version: 1, createdAt: NOW, updatedAt: NOW, tenantId: TENANT,
  })
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seed()
})

afterEach(() => {
  harness?.close()
})

async function snapshots(entryId = 'e1') {
  return db.select({ id: entryVersions.id, version: entryVersions.version, data: entryVersions.data })
    .from(entryVersions).where(eq(entryVersions.entryId, entryId)).orderBy(desc(entryVersions.version))
}

async function readEntry(id = 'e1') {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

async function capture<T>(p: Promise<T>) {
  try {
    return { threw: undefined as unknown, value: await p }
  } catch (err) {
    return { threw: err, value: undefined as T | undefined }
  }
}

describe('D3a — snapshot provenance under a mid-batch interleave (real D1)', () => {
  it('the version row describes the row it is labelled with, not this request payload', async () => {
    // Production D1 cannot make db.batch() atomic (conceded at entries.service.ts:938-939),
    // so legs run one at a time and another writer can land between them. Leg 1 = the entry
    // update, [writer B lands], leg 2 = the snapshot insert.
    const interleavingDb = Object.create(db) as Database
    interleavingDb.batch = (async (queries: Array<{ execute: () => Promise<unknown> }>) => {
      const results: unknown[] = []
      let firstError: unknown
      let leg = 0
      for (const query of queries) {
        try {
          const out = await query.execute()
          results.push(out)
          if (leg === 0) {
            // Writer B commits while this batch is still in flight.
            await db.update(entries)
              .set({ data: { title: 'writer-B' }, version: sql`${entries.version} + 1` })
              .where(eq(entries.id, 'e1'))
          }
        } catch (err) {
          firstError ??= err
          results.push([])
        }
        leg++
      }
      if (firstError) throw firstError
      return results
    }) as unknown as Database['batch']

    const settled = await capture(
      entriesService.update(interleavingDb, 'e1', { data: { title: 'writer-A' } }, 'u1', undefined, TENANT)
    )
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(true)

    const entry = await readEntry()
    expect(entry?.data).toEqual({ title: 'writer-B' })
    const rows = await snapshots()
    // The invariant: exactly one row at the entry's current version, and it carries the
    // CURRENT row contents. A stale pairing claims writer-A lived at writer-B's version.
    const atCurrent = rows.filter((r) => r.version === entry?.version)
    expect(atCurrent.length).toBe(1)
    expect(atCurrent[0]?.data).toEqual(entry?.data)
  })
})

describe('D3b — a superseded state must still be snapshotted (real D1)', () => {
  it('a pre-existing row at the version this call writes is corrected to the written state', async () => {
    // State left behind by the legacy partial-batch path: a row already sits at version 2
    // carrying someone else's payload while the entry row is still version 1.
    await db.insert(entryVersions).values({
      id: 'snap-ahead', entryId: 'e1', tenantId: TENANT, version: 2,
      data: { title: 'other-writer' }, createdBy: 'u9', createdAt: NOW,
    })

    const settled = await capture(
      entriesService.update(db, 'e1', { data: { title: 'mine' } }, 'u1', undefined, TENANT)
    )
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(true)

    const entry = await readEntry()
    expect(entry?.version).toBe(2)
    const rows = await snapshots()
    // One row per version, and the row at the current version is the current state —
    // otherwise the write this call committed was never snapshotted at all.
    expect(rows.length).toBe(1)
    expect(rows[0]?.data).toEqual(entry?.data)
  })
})

describe('D4 — an entry must have a snapshot of its original state', () => {
  it('create() records a version-1 snapshot carrying the written row', async () => {
    const settled = await capture(
      entriesService.create(db, { collectionId: 'c1', slug: 'brand-new', data: { title: 'original' } }, 'u1', TENANT)
    )
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(true)

    const entry = await readEntry((settled.value as { data?: { id?: string } } | undefined)?.data?.id ?? 'e1')
    expect(entry?.version).toBe(1)
    const rows = await snapshots(entry?.id ?? 'e1')
    expect(rows.map((r) => r.version)).toEqual([1])
    expect(rows[0]?.data).toEqual(entry?.data)
  })

  it('duplicate() records a version-1 snapshot for the copy', async () => {
    const settled = await capture(entriesService.duplicate(db, 'e1', 'u1', TENANT))
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(true)
    const copyId = (settled.value as { data?: { id?: string } } | undefined)?.data?.id ?? ''
    const rows = await snapshots(copyId)
    expect(rows.map((r) => r.version)).toEqual([1])
    expect(rows[0]?.data).toEqual((await readEntry(copyId))?.data)
  })

  it('a snapshot write failure never fails the create (best-effort, warn only)', async () => {
    // Force the snapshot leg to fail while the entries insert succeeds: the entry must
    // still be created (no new 500 path may be introduced by this fix).
    const brokenDb = Object.create(db) as Database
    brokenDb.insert = ((table: unknown) => {
      if (tableName(table) === 'entry_versions') {
        throw new Error('no such table: entry_versions')
      }
      return (db as unknown as { insert: (t: unknown) => never }).insert.call(db, table)
    }) as unknown as Database['insert']

    const settled = await capture(
      entriesService.create(brokenDb, { collectionId: 'c1', slug: 'partial', data: { title: 'kept' } }, 'u1', TENANT)
    )
    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(true)
  })
})
