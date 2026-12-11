/**
 * ROUND 10 LANE δ — DEFECT 2 (High): the `cache_tags` PURGE INDEX was read
 * unbounded and unscoped.
 *
 * Anchors (cache/snapshot.service.ts, re-read at write time): `getSnapshotKeysByTag`
 * (:573-581 pre-fix) and `getSnapshotKeysByTags` (:586-599 pre-fix) both ran
 * `select snapshotKey from cache_tags where tag = / in (…)` with NO `.limit()` and
 * NO `tenant_id` predicate, even though `cache_tags.tenant_id` is written by
 * `storeCacheTags` (:536-542) and the column exists. `getSnapshotKeysByTags` chunked
 * tags 50/query (correct for D1 variable limits) but accumulated EVERY returned row
 * into one in-memory Set, and `invalidateByTags` (:121-127 pre-fix) then fanned KV
 * writes over the whole set with no local guard.
 *
 * Why it is attacker-mintable: a list snapshot key embeds `filterHash`, and
 * `enforceSearchAllowlist` (public/query-filter.ts:210-217) returns filters UNTOUCHED
 * when `searchFields == null`; even when set it only gates `data.*` + `contains`. So
 * `filter[data.x][eq]=<any value>` mints a fresh base key that reaches KV and lands
 * `cache_tags` rows (public.service.ts:622-627 -> finalizeSnapshot storeCacheTags:223).
 *
 * Hypotheses pinned below:
 *  P1 the read returns an unbounded set (no LIMIT in the SQL at all).
 *  P2 overflow must be DETECTED, not assumed -> limit + 1 sentinel, dropped after read.
 *  P3 the cap must bound the TOTAL fan-out, not each statement (per-chunk limits would
 *     leave the accumulated set unbounded across >1 chunk).
 *  P4 a tenant-scoped purge must not reach another tenant's rows, and must NEVER drop a
 *     row it used to reach (`tenant_id` is nullable and only partially populated, see
 *     storeCacheTags docs) -> predicate is inclusive of NULL.
 *  P5 truncation must not certify: `invalidateByTags` folds it into `failedKeys` so the
 *     existing unconfirmed path in commands/engine.ts withholds the purge certification.
 *
 * Index finding (schema is owner-gated; read-only): `cache_tags` HAS
 * `cache_tags_tag_snapshot_idx` UNIQUE(tag, snapshotKey) (0025 -> 0032) and
 * `cache_tags_tenant_idx`(tenant_id) (0033), so the read is indexed, not merely
 * unbounded. There is no composite (tenant_id, tag), and the tag index does not cover
 * `tenant_id`, so a scoped read filters tenant from the row after an index seek.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { and, eq, sql } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { kvService } from '@/cache/kv.service'
import { logger } from '@/observability/logger'
import { getMetric, resetMetrics } from '@/observability/metrics'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createMockKV } from '../../../test-utils/mock-env'

const { snapshotService, CACHE_TAG_PURGE_INDEX_MAX_KEYS } = await import(
  `@/cache/snapshot.service?bypass=${Date.now()}`
)
const { invalidateByTags, PURGE_INDEX_TRUNCATED_MARKER } = await import(
  `@/cache/invalidation.service?bypass=${Date.now()}`
)

const TAG = 'collection:flooded'
const INSERT_CHUNK = 40

let harness: RealD1Harness
let db: Database
let kv: KVNamespace
let warnEvents: Array<[string, Record<string, unknown>]>

function baseKey(index: number, locale = 'en'): string {
  return `t1:snapshot:posts:${locale}:list:1:20:f${index}`
}

/** Seed `count` distinct snapshot keys under one tag, with an explicit tenant stamp. */
async function seedKeys(
  count: number,
  tag: string,
  tenantId: string | null,
  keyAt: (i: number) => string = (i) => baseKey(i)
): Promise<void> {
  const createdAt = new Date().toISOString()
  for (let i = 0; i < count; i += INSERT_CHUNK) {
    const rows = Array.from({ length: Math.min(INSERT_CHUNK, count - i) }, (_, j) => {
      const index = i + j
      return {
        id: `row-${tag}-${index}`,
        tag,
        snapshotKey: keyAt(index),
        createdAt,
        tenantId,
      }
    })
    await db.insert(cacheTags).values(rows)
  }
}

function eventsFor(event: string): Array<Record<string, unknown>> {
  return warnEvents.filter(([message]) => message === event).map(([, context]) => context)
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  kv = createMockKV()
  kvService.__resetInMemorySnapshotCacheForTests()
  resetMetrics()
  warnEvents = []
  vi.spyOn(logger, 'warn').mockImplementation(
    (message: string, context: Record<string, unknown> = {}) => {
      warnEvents.push([message, context])
    }
  )
})

afterEach(() => {
  vi.restoreAllMocks()
  harness.close()
  kvService.__resetInMemorySnapshotCacheForTests()
})

describe('purge index reads are bounded (P1/P2)', () => {
  it('exports a positive integer cap', () => {
    expect(Number.isInteger(CACHE_TAG_PURGE_INDEX_MAX_KEYS)).toBe(true)
    expect(CACHE_TAG_PURGE_INDEX_MAX_KEYS).toBeGreaterThan(0)
  })

  it('returns every key when the index fits under the cap', async () => {
    await seedKeys(7, TAG, 't1')

    const result = await snapshotService.getSnapshotKeysForPurge(db, [TAG])

    expect(result.truncated).toBe(false)
    expect(result.keys.length).toBe(7)
    expect(result.scanned).toBe(7)
    expect(eventsFor('cache_tags_purge_read_truncated').length).toBe(0)
  })

  it('caps the read and DETECTS overflow via the limit+1 sentinel (P2)', async () => {
    await seedKeys(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 25, TAG, 't1')

    const result = await snapshotService.getSnapshotKeysForPurge(db, [TAG])

    expect(result.keys.length).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(result.truncated).toBe(true)
    // Exactly cap + 1 rows came back: the extra row is the PROOF, and it is dropped
    // from `keys` rather than silently kept or silently assumed.
    expect(result.scanned).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 1)
    expect(result.limit).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
  })

  it('is loud: warn + counter, never a silent truncation', async () => {
    await seedKeys(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 5, TAG, 't1')

    await snapshotService.getSnapshotKeysForPurge(db, [TAG])

    const truncated = eventsFor('cache_tags_purge_read_truncated')
    expect(truncated.length).toBe(1)
    const context = truncated[0] ?? {}
    expect(context.kept).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(context.limit).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(Number(context.scanned)).toBeGreaterThan(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(getMetric('cache_tags_purge_read_truncated_total', {})).toBeGreaterThanOrEqual(1)
  })

  it('bounds BOTH legacy entry points, not only the new one', async () => {
    await seedKeys(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 40, TAG, 't1')

    const byTag = await snapshotService.getSnapshotKeysByTag(db, TAG)
    const byTags = await snapshotService.getSnapshotKeysByTags(db, [TAG])

    expect(byTag.length).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(byTags.length).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    // The legacy signatures cannot carry the signal, so the warn must.
    expect(eventsFor('cache_tags_purge_read_truncated').length).toBe(2)
  })
})

describe('the cap bounds the TOTAL fan-out, not each statement (P3)', () => {
  it('accumulates across tag chunks and stops at the cap', async () => {
    // 60 tags -> two 50-tag statements. One key per tag, so a per-statement limit
    // would have returned 50 + 50 = 100 keys for maxKeys=30.
    const tags = Array.from({ length: 60 }, (_, i) => `entry:bulk${i}`)
    for (const [i, tag] of tags.entries()) {
      await seedKeys(1, tag, 't1', () => baseKey(i))
    }

    const result = await snapshotService.getSnapshotKeysForPurge(db, tags, { maxKeys: 30 })

    expect(result.keys.length).toBe(30)
    expect(result.truncated).toBe(true)
    // Second chunk never ran: the cap is on the accumulated set.
    expect(result.scanned).toBe(31)
  })

  it('walks multiple chunks unharmed when the total fits', async () => {
    const tags = Array.from({ length: 60 }, (_, i) => `entry:fits${i}`)
    for (const [i, tag] of tags.entries()) {
      await seedKeys(1, tag, 't1', () => baseKey(i))
    }

    const result = await snapshotService.getSnapshotKeysForPurge(db, tags)

    expect(result.truncated).toBe(false)
    expect(result.keys.length).toBe(60)
  })

  it('deduplicates a key shared by several tags before charging the cap', async () => {
    const shared = 't1:snapshot:posts:en:list:1:20:shared'
    await seedKeys(1, 'collection:a', 't1', () => shared)
    await seedKeys(1, 'collection:b', 't1', () => shared)

    const result = await snapshotService.getSnapshotKeysForPurge(db, [
      'collection:a',
      'collection:b',
    ])

    expect(result.keys).toEqual([shared])
    // W5-03: DISTINCT collapses the shared key inside the single chunk, so
    // one distinct row is scanned (was 2 raw rows pre-DISTINCT).
    expect(result.scanned).toBe(1)
    expect(result.truncated).toBe(false)
  })

  it('clamps a nonsensical maxKeys instead of reading everything', async () => {
    await seedKeys(3, TAG, 't1')

    const result = await snapshotService.getSnapshotKeysForPurge(db, [TAG], { maxKeys: 0 })

    expect(result.limit).toBeGreaterThan(0)
    expect(result.keys.length).toBeLessThanOrEqual(result.limit)
  })
})

describe('tenant scoping narrows only positively-owned rows (P4)', () => {
  const OTHER = 't1:snapshot:posts:en:list:1:20:other'
  const OWNED = 't1:snapshot:posts:en:list:1:20:owned'
  const UNKNOWN = 't1:snapshot:posts:en:list:1:20:unknown'

  async function seedMixed(): Promise<void> {
    const createdAt = new Date().toISOString()
    await db.insert(cacheTags).values([
      { id: 'm1', tag: 'locale:en', snapshotKey: OWNED, createdAt, tenantId: 'tenant-a' },
      { id: 'm2', tag: 'locale:en', snapshotKey: OTHER, createdAt, tenantId: 'tenant-b' },
      { id: 'm3', tag: 'locale:en', snapshotKey: UNKNOWN, createdAt, tenantId: null },
    ])
  }

  it('excludes a different tenant but keeps unattributed rows', async () => {
    await seedMixed()

    const scoped = await snapshotService.getSnapshotKeysForPurge(db, ['locale:en'], {
      tenantScope: 'tenant-a',
    })

    expect(scoped.keys).toContain(OWNED)
    // NULL tenant_id rows STAY in scope: dropping them would turn a cross-tenant
    // over-purge into a same-tenant UNDER-purge (stale published content).
    expect(scoped.keys).toContain(UNKNOWN)
    expect(scoped.keys).not.toContain(OTHER)
    expect(scoped.truncated).toBe(false)
  })

  it('an absent scope reproduces the historic cross-scope read (no invented default)', async () => {
    await seedMixed()

    const unscoped = await snapshotService.getSnapshotKeysForPurge(db, ['locale:en'])
    const globalSentinel = await snapshotService.getSnapshotKeysForPurge(db, ['locale:en'], {
      tenantScope: 'global',
    })

    expect(unscoped.keys.length).toBe(3)
    // 'global' is the unscoped sentinel storeCacheTags normalizes to NULL, so it must
    // NOT be turned into a tenant predicate that would silently narrow the purge.
    expect(globalSentinel.keys.length).toBe(3)
  })
})

describe('a truncated read cannot certify the purge (P5)', () => {
  it('invalidateByTags folds truncation into failedKeys and flags it', async () => {
    await seedKeys(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 12, TAG, 't1')

    const result = await invalidateByTags(db, kv, [TAG])

    expect(result.truncated).toBe(true)
    // The certification gate commands/engine.ts already honours: non-empty failedKeys
    // => recordCachePurgeFailure('kv_invalidate_partial'), no Cache-Tag-Purge headers.
    expect(result.failedKeys.length).toBeGreaterThan(0)
    expect(result.failedKeys).toContain(PURGE_INDEX_TRUNCATED_MARKER)
    // The marker is not a snapshot key: it must never leak into the invalidated set.
    expect(result.invalidatedKeys).not.toContain(PURGE_INDEX_TRUNCATED_MARKER)
    // And it must not parse as one, so a future consumer cannot act on it as a key.
    expect(result.invalidatedKeys.every((k: string) => k.includes(':snapshot:'))).toBe(true)
  })

  it('bounds the KV bump fan-out at the cap', async () => {
    // One distinct locale per key -> one (tenant, collection, locale) tuple per key,
    // so the bump count IS the fan-out the read authorises.
    await seedKeys(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 60, TAG, 't1', (i) =>
      `t1:snapshot:posts:loc${i}:list:1:20:f`
    )
    const bumps = vi.spyOn(kvService, 'incrementVersion').mockResolvedValue(2)

    const result = await invalidateByTags(db, kv, [TAG])

    // Pre-fix this was the full seeded row count (560) with no ceiling at all.
    expect(bumps.mock.calls.length).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(result.invalidatedKeys.length).toBe(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(result.truncated).toBe(true)
  })

  it('a normal purge still certifies: no marker, no false alarm', async () => {
    await seedKeys(3, TAG, 't1')
    const bumps = vi.spyOn(kvService, 'incrementVersion').mockResolvedValue(2)

    const result = await invalidateByTags(db, kv, [TAG])

    expect(result.truncated).toBe(false)
    expect(result.failedKeys).toEqual([])
    expect(result.invalidatedKeys.length).toBe(3)
    expect(bumps).toHaveBeenCalledTimes(1)
    expect(eventsFor('cache_tags_purge_read_truncated').length).toBe(0)
  })

  it('a read failure still propagates rather than reporting an empty success', async () => {
    await seedKeys(2, TAG, 't1')
    const failingDb = {
      selectDistinct: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => Promise.reject(new Error('d1 timeout while draining the purge index')),
            }),
          }),
        }),
      }),
    } as unknown as Database

    await expect(invalidateByTags(failingDb, kv, [TAG])).rejects.toThrow('d1 timeout')
  })
})

describe('destroyCollectionCache reports a capped teardown read', () => {
  it('flags purgeIndexTruncated instead of claiming the mirror is drained', async () => {
    const SEEDED = CACHE_TAG_PURGE_INDEX_MAX_KEYS + 9
    await seedKeys(SEEDED, TAG, 't1')
    const bumps = vi.spyOn(kvService, 'incrementVersion').mockResolvedValue(2)
    const { destroyCollectionCache } = await import(
      `@/cache/invalidation.service?bypass=${Date.now() + 1}`
    )

    const result = await destroyCollectionCache({
      db,
      kv,
      collectionId: 'flooded',
      collectionSlug: 'posts',
    })

    expect(result.purgeIndexTruncated).toBe(true)
    expect(result.reason).toBe('purge_index_truncated')
    // Exactly the rows the capped read could not see survive: the teardown drained
    // `cap` keys and no more, and it SAYS so rather than reporting a clean delete.
    const remaining = await db
      .select({ n: sql<number>`count(*)` })
      .from(cacheTags)
      .where(and(eq(cacheTags.tag, TAG)))
    expect(Number(remaining[0]?.n ?? 0)).toBe(SEEDED - CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(Number(remaining[0]?.n ?? 0)).toBeGreaterThan(0)
    expect(result.tagRowsRemoved).toBeLessThanOrEqual(CACHE_TAG_PURGE_INDEX_MAX_KEYS)
    expect(bumps.mock.calls.length).toBeGreaterThan(0)
  })

  it('stays silent and complete for a small index', async () => {
    await seedKeys(2, TAG, 't1')
    vi.spyOn(kvService, 'incrementVersion').mockResolvedValue(2)
    const { destroyCollectionCache } = await import(
      `@/cache/invalidation.service?bypass=${Date.now() + 2}`
    )

    const result = await destroyCollectionCache({
      db,
      kv,
      collectionId: 'flooded',
      collectionSlug: 'posts',
    })

    expect(result.purgeIndexTruncated).toBeUndefined()
    expect(result.reason).toBeUndefined()
    expect((await db.select().from(cacheTags)).length).toBe(0)
  })
})
