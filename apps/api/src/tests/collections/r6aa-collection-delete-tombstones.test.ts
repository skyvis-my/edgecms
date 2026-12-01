/**
 * R6-AA: deleting a collection must evict its ENTRIES on offline sync clients.
 *
 * The sync plane is cursor-based: `GET /api/sync/pull` replays `change_log` rows,
 * and the admin client applies them in
 * `apps/admin/src/features/sync/sync-engine.ts:628-643`, where ONLY
 * `entityType === 'entry' && changeType === 'delete'` pushes an id into
 * `entryIdsToDelete`. A `collection`/`delete` row removes the collection row from
 * Dexie and nothing else. So a collection delete that writes one collection
 * tombstone leaves every entry the cascade destroyed resident on the client
 * forever — and re-pushable against a collection that no longer exists.
 *
 * Test-first against the pre-change implementation: the cascade is real and
 * provable today, the entry tombstones are not.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, eq, type SQL } from 'drizzle-orm'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { changeLog, collections, entries, entryVersions, tenants } from '@/database/schema'
import { collectionsService } from '@/collections/collections.service'
import { pullSyncChanges } from '@/sync/sync.service'
import { getMetric, resetMetrics } from '@/observability/metrics'

const now = '2026-07-01T00:00:00.000Z'
/** Mirrors COLLECTION_DELETE_TOMBSTONE_CHUNK_SIZE; kept literal so this file compiles pre-change. */
const CHUNK = 100
/** Mirrors COLLECTION_DELETE_TOMBSTONE_MAX. */
const MAX = 1000

let harness: RealD1Harness
let db: Database

async function seedCollection(id: string, tenantId = 'acme') {
  await db.insert(collections).values({
    id,
    tenantId,
    name: id,
    slug: id,
    singleton: false,
    fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: now,
    updatedAt: now,
  })
}

async function seedEntry(id: string, collectionId: string, tenantId = 'acme') {
  await db.insert(entries).values({
    id,
    collectionId,
    slug: id,
    status: 'published',
    data: { title: id },
    tenantId,
    createdAt: now,
    updatedAt: now,
  })
}

/** Bulk seed N entries for one collection in one statement (keeps the cap test fast). */
async function seedEntriesBulk(collectionId: string, count: number) {
  await harness.execute(
    `INSERT INTO entries ("id", "collectionId", "slug", "status", "data", "version", "createdAt", "updatedAt", "tenant_id")
     WITH RECURSIVE cnt(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM cnt WHERE n < ${count})
     SELECT 'e-' || n, ?, 's-' || n, 'draft', '{}', 1, ?, ?, 'acme' FROM cnt`,
    [collectionId, now, now]
  )
}

async function changeRows(where?: SQL) {
  const query = db.select().from(changeLog)
  return where ? await query.where(where).all() : await query.all()
}

/**
 * Every entry/delete row in the log. The entry rows are gone by the time this
 * runs, so "belonged to the deleted collection" is decided by the ids a test
 * seeded rather than by a join.
 */
function entryTombstones() {
  return changeRows(
    and(eq(changeLog.entityType, 'entry'), eq(changeLog.changeType, 'delete'))
  )
}

async function entryIdSet() {
  return new Set((await entryTombstones()).map((r) => r.entityId))
}

async function entryRowCount(collectionId: string) {
  const rows = await db.select().from(entries).where(eq(entries.collectionId, collectionId)).all()
  return rows.length
}

beforeEach(async () => {
  resetMetrics()
  harness = await createRealD1()
  db = createDb(harness.db)
  await db.insert(tenants).values(
    ['acme', 'beta'].map((slug) => ({
      id: slug,
      slug,
      name: slug,
      localeCatalog: ['en'],
      mediaAllowedMimeTypes: ['image/png'],
      createdAt: now,
      updatedAt: now,
    }))
  )
})

afterEach(() => harness?.close())

describe('R6-AA premise: the entries -> collections FK cascade really fires on this stack', () => {
  it('deleting a collection removes its entry rows (no orphans) and cascades entry_versions too', async () => {
    await seedCollection('c1')
    await seedEntry('e1', 'c1')
    await seedEntry('e2', 'c1')
    await db.insert(entryVersions).values({
      id: 'v1',
      entryId: 'e1',
      version: 1,
      data: { title: 'e1' },
      createdAt: now,
    })

    const result = await collectionsService.deleteById(db, 'c1', 'acme')
    expect(result.success).toBe(true)

    expect(await entryRowCount('c1')).toBe(0)
    expect((await db.select().from(entryVersions).all()).length).toBe(0)

    // The cascade is enforced, not merely declared: this harness pins
    // PRAGMA foreign_keys = ON to match real Cloudflare D1 (test-utils/real-d1.ts).
    const fkState = await harness.execute('PRAGMA foreign_keys')
    expect(Number(fkState.rows[0]?.[0])).toBe(1)
  })
})

describe('R6-AA: collection delete writes one entry tombstone per cascaded entry', () => {
  it('writes an entry/delete change_log row for every entry the cascade removed', async () => {
    await seedCollection('c1')
    await seedEntry('e1', 'c1')
    await seedEntry('e2', 'c1')
    await seedEntry('e3', 'c1')

    const result = await collectionsService.deleteById(db, 'c1', 'acme')
    expect(result.success).toBe(true)

    const ids = await entryIdSet()
    expect(ids.has('e1')).toBe(true)
    expect(ids.has('e2')).toBe(true)
    expect(ids.has('e3')).toBe(true)
    expect((await entryTombstones()).length).toBe(3)
  })

  it('produces the exact row shape the single-entry delete path produces (payload null, commandId null)', async () => {
    // entry-handlers.ts `handleDelete` returns
    //   auditEntries: [{ entityType: 'entry', entityId, action: 'delete' }]
    // with no `changes`; engine.ts `recordChangeLog` hands that verbatim to
    // commandsRepository.insertChangeLogEntries, which writes changeType 'delete'
    // and payload null. The collection path bypasses the command engine, so
    // commandId is null — the same value the adjacent collection tombstone uses.
    await seedCollection('c1')
    await seedEntry('e1', 'c1')

    await collectionsService.deleteById(db, 'c1', 'acme')

    const row = (
      await changeRows(and(eq(changeLog.entityType, 'entry'), eq(changeLog.entityId, 'e1')))
    )[0]

    expect(row).toBeDefined()
    if (!row) throw new Error('no entry/delete tombstone was written for e1')
    expect(row.changeType).toBe('delete')
    expect(row.payload).toBeNull()
    expect(row.commandId).toBeNull()
    expect(row.tenantScope).toBe('acme')
    expect(typeof row.sequence).toBe('number')
    expect(typeof row.timestamp).toBe('string')
  })

  it('does not tombstone entries belonging to a different collection', async () => {
    await seedCollection('c1')
    await seedCollection('c2')
    await seedEntry('mine-1', 'c1')
    await seedEntry('theirs-1', 'c2')

    await collectionsService.deleteById(db, 'c1', 'acme')

    const ids = await entryIdSet()
    expect(ids.has('mine-1')).toBe(true)
    expect(ids.has('theirs-1')).toBe(false)
    const other = await db.select().from(entries).where(eq(entries.id, 'theirs-1')).all()
    expect(other.length).toBe(1)
  })

  it('still writes the collection tombstone, and entry tombstones precede it in the cursor', async () => {
    await seedCollection('c1')
    await seedEntry('e1', 'c1')

    await collectionsService.deleteById(db, 'c1', 'acme')

    const collectionRow = (
      await changeRows(
        and(eq(changeLog.entityType, 'collection'), eq(changeLog.entityId, 'c1'))
      )
    )[0]
    expect(collectionRow?.changeType).toBe('delete')

    const entryRow = (await changeRows(eq(changeLog.entityId, 'e1')))[0]
    if (!entryRow || !collectionRow) {
      throw new Error('expected both an entry and a collection tombstone in the log')
    }
    // A client that applies only a prefix of the log must never reach the
    // collection row while one of its entries is still un-evicted.
    expect(entryRow.sequence).toBeLessThan(collectionRow.sequence)
  })

  it('writes nothing when the collection does not exist', async () => {
    const result = await collectionsService.deleteById(db, 'nope', 'acme')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('NOT_FOUND')
    expect((await changeRows()).length).toBe(0)
  })

  it('crosses the chunk boundary without losing or duplicating a tombstone', async () => {
    await seedCollection('c1')
    await seedEntriesBulk('c1', CHUNK * 2 + 5)

    await collectionsService.deleteById(db, 'c1', 'acme')

    const ids = await entryIdSet()
    expect(ids.size).toBe(CHUNK * 2 + 5)
  })

  it('bounds the tombstone fan-out at MAX and flags the truncation instead of blowing the invocation', async () => {
    await seedCollection('c1')
    await seedEntriesBulk('c1', MAX + 1)

    await collectionsService.deleteById(db, 'c1', 'acme')

    expect((await entryIdSet()).size).toBe(MAX)
    expect(getMetric('collection_delete_tombstones_truncated_total')).toBe(1)
    expect(await entryRowCount('c1')).toBe(0)
  })

  it('surfaces the entry tombstones through the real pull path so a client advances past them', async () => {
    await seedCollection('c1')
    await seedEntry('e1', 'c1')
    await seedEntry('e2', 'c1')

    // Establish a real client cursor before the delete.
    const before = await pullSyncChanges({ db, cursor: 0, limit: 100, tenantScope: 'acme' })
    const cursor = before.cursor

    await collectionsService.deleteById(db, 'c1', 'acme')

    const after = await pullSyncChanges({ db, cursor, limit: 100, tenantScope: 'acme' })
    const entryDeletes = after.changes.filter(
      (c) => c.entityType === 'entry' && c.changeType === 'delete'
    )
    expect(entryDeletes.map((c) => c.entityId).sort()).toEqual(['e1', 'e2'])
    // Both land in one page and the cursor clears them: nothing is left unpulled.
    expect(after.hasMore).toBe(false)
    expect(after.cursor).toBeGreaterThan(cursor)
  })

  it('a tombstone write failure never turns a committed delete into a failed delete', async () => {
    await seedCollection('c1')
    await seedEntry('e1', 'c1')
    await harness.execute('DROP TABLE change_log')

    const result = await collectionsService.deleteById(db, 'c1', 'acme')
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.id).toBe('c1')
  })
})
