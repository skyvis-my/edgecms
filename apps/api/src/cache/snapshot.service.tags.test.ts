import { describe, expect, it, vi } from 'bun:test'
import { Database as BunSqlite } from 'bun:sqlite'
import { drizzle as drizzleBunSqlite } from 'drizzle-orm/bun-sqlite'
import { eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { cacheTags } from '@/database/schema'

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findBySlug: vi.fn() },
}))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findByCollectionAndSlug: vi.fn(),
    findVisibleByCollection: vi.fn(),
  },
}))
vi.mock('@/relations/relations.resolver', () => ({
  relationsResolver: { populate: vi.fn(), populateMany: vi.fn() },
}))

const { snapshotService, sweepCacheTags } = await import(
  `./snapshot.service?bypass=${Date.now()}`
)

function createDb(): Database {
  const sqlite = new BunSqlite(':memory:')
  sqlite.run(
    'CREATE TABLE cache_tags (id TEXT PRIMARY KEY, tag TEXT NOT NULL, snapshotKey TEXT NOT NULL, createdAt TEXT NOT NULL, tenant_id TEXT)'
  )
  sqlite.run(
    'CREATE UNIQUE INDEX cache_tags_tag_snapshot_idx ON cache_tags (tag, snapshotKey)'
  )
  return drizzleBunSqlite(sqlite) as unknown as Database
}

async function rowsFor(db: Database, snapshotKey: string) {
  return db
    .select()
    .from(cacheTags)
    .where(eq(cacheTags.snapshotKey, snapshotKey))
}

async function allRows(db: Database) {
  return db.select().from(cacheTags)
}

describe('storeCacheTags base-key semantics', () => {
  it('re-store against the same base key only inserts new tags (no rewrite churn)', async () => {
    // Tag sets are a deterministic function of the base key in prod, so the old
    // DELETE+INSERT rewrite re-wrote identical rows on every snapshot miss.
    // Insert-or-ignore keeps a superset across differing calls (over-purge is
    // the safe direction); rows still heal via the aged sweep.
    const db = createDb()
    const baseKey = 't1:snapshot:posts:en:list:1:20:abc'

    await snapshotService.storeCacheTags(db, baseKey, ['collection:c1', 'locale:en'])
    await snapshotService.storeCacheTags(db, baseKey, ['collection:c2'])
    await snapshotService.storeCacheTags(db, baseKey, ['collection:c1', 'locale:en'])

    const rows = await rowsFor(db, baseKey)
    expect(rows.map((row) => row.tag).sort()).toEqual(['collection:c1', 'collection:c2', 'locale:en'])
    expect((await allRows(db)).length).toBe(3)
  })

  it('re-store leaves rows of other base keys untouched', async () => {
    const db = createDb()
    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:en:list:1:20:a', [
      'collection:c1',
    ])
    await snapshotService.storeCacheTags(db, 't2:snapshot:posts:en:list:1:20:a', [
      'collection:c9',
    ])
    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:en:list:1:20:a', [
      'collection:c1',
      'locale:en',
    ])

    expect((await rowsFor(db, 't1:snapshot:posts:en:list:1:20:a')).length).toBe(2)
    expect((await rowsFor(db, 't2:snapshot:posts:en:list:1:20:a')).length).toBe(1)
  })

  it('empty tag list is a no-op (rows age out via sweep)', async () => {
    const db = createDb()
    const baseKey = 'global:snapshot:posts:en:singleton'
    await snapshotService.storeCacheTags(db, baseKey, ['collection:c1'])
    await snapshotService.storeCacheTags(db, baseKey, [])
    expect((await rowsFor(db, baseKey)).length).toBe(1)
  })
})

describe('sweepCacheTags', () => {
  it('prunes legacy versioned-key rows and aged rows, keeps fresh base-key rows', async () => {
    const db = createDb()
    const now = Date.now()
    const fresh = new Date(now - 60_000).toISOString()
    const aged = new Date(now - 48 * 3600 * 1000).toISOString()

    await db.insert(cacheTags).values([
      // Legacy versioned keys (orphaned by base-key storage)
      { id: 'l1', tag: 'collection:c1', snapshotKey: 'v1:snapshot:posts:en:list', createdAt: fresh },
      { id: 'l2', tag: 'collection:c1', snapshotKey: 't1:v3:snapshot:posts:en:list', createdAt: fresh },
      // Aged base-key row (KV snapshot long expired)
      { id: 'a1', tag: 'collection:c2', snapshotKey: 't1:snapshot:pages:en:singleton', createdAt: aged },
      // Fresh base-key rows — must survive
      { id: 'k1', tag: 'collection:c3', snapshotKey: 't1:snapshot:posts:en:list:1:20:h', createdAt: fresh },
      { id: 'k2', tag: 'locale:en', snapshotKey: 'global:snapshot:posts:en:list:1:20:h', createdAt: fresh },
      // Slug containing ':v' must NOT be treated as a version prefix
      { id: 'k3', tag: 'collection:c4', snapshotKey: 'global:snapshot:videos:en:list:1:20:h', createdAt: fresh },
    ])

    const result = await sweepCacheTags(db)

    expect(result.deleted).toBe(3)
    const remaining = (await allRows(db)).map((row) => row.id).sort()
    expect(remaining).toEqual(['k1', 'k2', 'k3'])
  })

  it('honors a custom maxAgeSeconds window (floor 3600s)', async () => {
    const db = createDb()
    const now = Date.now()
    await db.insert(cacheTags).values([
      {
        id: 'old',
        tag: 'collection:c1',
        snapshotKey: 't1:snapshot:posts:en:list',
        createdAt: new Date(now - 2 * 3600 * 1000).toISOString(),
      },
      {
        id: 'new',
        tag: 'collection:c1',
        snapshotKey: 't1:snapshot:posts:en:entry:e1:none:1',
        createdAt: new Date(now - 60_000).toISOString(),
      },
    ])

    const result = await sweepCacheTags(db, { maxAgeSeconds: 3600 })
    expect(result.deleted).toBe(1)
    expect((await allRows(db)).map((row) => row.id)).toEqual(['new'])
  })

  it('is a no-op on a clean table', async () => {
    const db = createDb()
    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:en:list:1:20:h', [
      'collection:c1',
    ])
    const result = await sweepCacheTags(db)
    expect(result.deleted).toBe(0)
    expect((await allRows(db)).length).toBe(1)
  })
})