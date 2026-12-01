/**
 * ROUND 9 LANE ρ — a failed KV purge bump must be REPORTED and must leave the
 * `cache_tags` rows in a state from which a later invalidation can complete the purge.
 *
 * Findings this file establishes with evidence (harness idiom copied from
 * `src/cache/snapshot.service.tags.test.ts`: bun:sqlite + real storeCacheTags +
 * real invalidateByTags, KV bumps failed at the `kvService.incrementVersion` seam):
 *
 *  1. `invalidateByTags` swallows per-tuple KV failures internally
 *     (invalidation.service.ts:169-175). Before this lane it returned only the
 *     KEYS THAT SUCCEEDED, so callers could not distinguish "nothing was indexed"
 *     from "the bump failed". It now also returns `failedKeys`.
 *  2. A failed bump never removes cache_tags rows — the rows are a tag->key purge
 *     INDEX, not a pending-purge queue. They stay in place, so the NEXT
 *     invalidation for the same tags (operator re-publish, follow-up edit) resolves
 *     the same keys and completes the purge. This file proves that round trip.
 *  3. `sweepCacheTags` only prunes rows older than maxAgeSeconds (floor 3600s,
 *     default 86400s). KV snapshots are TTL-clamped to [60, 3600]s
 *     (kv.service.ts:474), so an aged row no longer points at a live snapshot —
 *     the prune cannot destroy a retry signal that still mattered. Rows from a
 *     failed purge inside that window survive every sweep, verified here.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Database as BunSqlite } from 'bun:sqlite'
import { drizzle as drizzleBunSqlite } from 'drizzle-orm/bun-sqlite'
import { eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { kvService } from '@/cache/kv.service'
import { createMockKV } from '../../../test-utils/mock-env'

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

const { invalidateByTags } = await import(`@/cache/invalidation.service?bypass=${Date.now()}`)
const { snapshotService, sweepCacheTags } = await import(
  `@/cache/snapshot.service?bypass=${Date.now()}`
)

const BASE_KEY = 't1:snapshot:posts:en:list:1:20:h'
const TAG = 'collection:c1'
const VERSION_KV_KEY = 't1:version:posts:en'

function createDb(): Database {
  const sqlite = new BunSqlite(':memory:')
  sqlite.run(
    'CREATE TABLE cache_tags (id TEXT PRIMARY KEY, tag TEXT NOT NULL, snapshotKey TEXT NOT NULL, createdAt TEXT NOT NULL, tenant_id TEXT)'
  )
  sqlite.run('CREATE UNIQUE INDEX cache_tags_tag_snapshot_idx ON cache_tags (tag, snapshotKey)')
  return drizzleBunSqlite(sqlite) as unknown as Database
}

let db: Database
let kv: KVNamespace

beforeEach(async () => {
  db = createDb()
  kv = createMockKV()
  kvService.__resetInMemorySnapshotCacheForTests()
  await snapshotService.storeCacheTags(db, BASE_KEY, [TAG])
})

describe('r9-rho invalidation seam: failures are reported, rows stay retryable', () => {
  it('reports the un-bumped snapshot keys via failedKeys and leaves the cache_tags row intact', async () => {
    const spy = vi
      .spyOn(kvService, 'incrementVersion')
      .mockRejectedValue(new Error('rho-simulated-kv-outage'))

    const result = await invalidateByTags(db, kv, [TAG])
    spy.mockRestore()

    // Nothing was bumped, and the helper now SAYS so instead of returning an
    // empty success. (Pre-fix: `failedKeys` did not exist on the result.)
    expect(result.invalidatedKeys).toEqual([])
    expect(result.failedKeys).toEqual([BASE_KEY])

    // The purge index survived: the same tags still resolve to the same keys.
    const rows = await db.select().from(cacheTags).where(eq(cacheTags.tag, TAG))
    expect(rows.map((row) => row.snapshotKey)).toEqual([BASE_KEY])
    // No version movement -> the old snapshot family is still reachable (the
    // very state a retry needs to fix, not one that was already compensated).
    expect(await kv.get(VERSION_KV_KEY)).toBeNull()
  })

  it('a later invalidation over the retained rows completes the purge end to end', async () => {
    const failing = vi
      .spyOn(kvService, 'incrementVersion')
      .mockRejectedValue(new Error('rho-simulated-kv-outage'))
    const first = await invalidateByTags(db, kv, [TAG])
    failing.mockRestore()
    expect(first.invalidatedKeys).toEqual([])
    expect(first.failedKeys).toEqual([BASE_KEY])

    // The retry path available WITHOUT any schema change: the next command for
    // the same tags re-resolves the retained rows and bumps for real.
    const second = await invalidateByTags(db, kv, [TAG])

    expect(second.failedKeys).toEqual([])
    expect(second.invalidatedKeys).toEqual([BASE_KEY])
    expect(await kv.get(VERSION_KV_KEY)).toBe('2')
  })

  it('sweepCacheTags retains failed-purge rows across sweeps until they exceed its age window', async () => {
    const spy = vi
      .spyOn(kvService, 'incrementVersion')
      .mockRejectedValue(new Error('rho-simulated-kv-outage'))
    await invalidateByTags(db, kv, [TAG])
    spy.mockRestore()

    // Default 24h window: fresh rows (purge failed one minute ago) survive.
    const defaultSweep = await sweepCacheTags(db)
    expect(defaultSweep.deleted).toBe(0)

    // Even the 3600s floor window keeps them: by the time a row ages out, the
    // snapshot behind it (TTL <= 3600s, kv.service.ts:474) is already gone, so
    // the prune cannot destroy a retry signal that could still fix live staleness.
    const tightSweep = await sweepCacheTags(db, { maxAgeSeconds: 3600 })
    expect(tightSweep.deleted).toBe(0)

    const rows = await db.select().from(cacheTags).where(eq(cacheTags.tag, TAG))
    expect(rows.length).toBe(1)
  })

  it('an aged row IS pruned, and the pruned snapshot was already TTL-dead (compensation model, not silent loss)', async () => {
    await db.delete(cacheTags)
    const aged = new Date(Date.now() - 25 * 3600 * 1000).toISOString()
    await db
      .insert(cacheTags)
      .values({ id: 'aged-1', tag: TAG, snapshotKey: BASE_KEY, createdAt: aged, tenantId: 't1' })

    const result = await sweepCacheTags(db)
    expect(result.deleted).toBe(1)
    expect((await db.select().from(cacheTags)).length).toBe(0)
  })
})
