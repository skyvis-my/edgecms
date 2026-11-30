import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Database as BunSqlite } from 'bun:sqlite'
import { drizzle as drizzleBunSqlite } from 'drizzle-orm/bun-sqlite'
import { count, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { logger } from '@/observability/logger'
import { getMetric, resetMetrics } from '@/observability/metrics'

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

const { snapshotService, CACHE_TAG_STORE_MAX_TAGS } = await import(
  `./snapshot.service?bypass=${Date.now()}`
)

function createDb(): Database {
  const sqlite = new BunSqlite(':memory:')
  sqlite.run(
    'CREATE TABLE cache_tags (id TEXT PRIMARY KEY, tag TEXT NOT NULL, snapshotKey TEXT NOT NULL, createdAt TEXT NOT NULL, tenant_id TEXT)'
  )
  return drizzleBunSqlite(sqlite) as unknown as Database
}

async function rowCount(db: Database, snapshotKey: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(cacheTags)
    .where(sql`${cacheTags.snapshotKey} = ${snapshotKey}`)
  return Number(rows[0]?.n ?? 0)
}

const warnEvents: Array<[string, Record<string, unknown>]> = []

function eventsFor(event: string): Array<Record<string, unknown>> {
  return warnEvents.filter(([message]) => message === event).map(([, context]) => context)
}

beforeEach(() => {
  resetMetrics()
  warnEvents.length = 0
  vi.spyOn(logger, 'warn').mockImplementation((message: string, context: Record<string, unknown> = {}) => {
    warnEvents.push([message, context])
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('storeCacheTags bounds the tag payload per snapshot', () => {
  it('exports a hard cap', () => {
    expect(Number.isInteger(CACHE_TAG_STORE_MAX_TAGS)).toBe(true)
    expect(CACHE_TAG_STORE_MAX_TAGS).toBeGreaterThan(0)
  })

  it('caps stored rows at the cap instead of writing an unbounded batch', async () => {
    const db = createDb()
    const tags = Array.from({ length: CACHE_TAG_STORE_MAX_TAGS + 120 }, (_, i) => `locale:l${i}`)

    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:en:list:1:20:abc', tags)

    expect(await rowCount(db, 't1:snapshot:posts:en:list:1:20:abc')).toBe(CACHE_TAG_STORE_MAX_TAGS)
  })

  it('logs and counts the truncation rather than dropping tags silently', async () => {
    const db = createDb()
    const tags = Array.from({ length: CACHE_TAG_STORE_MAX_TAGS + 7 }, (_, i) => `locale:l${i}`)

    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:fr:list:1:20:abc', tags)

    const truncated = eventsFor('cache_tags_truncated')
    expect(truncated.length).toBe(1)
    const context = truncated[0] ?? {}
    expect(context.kept).toBe(CACHE_TAG_STORE_MAX_TAGS)
    expect(context.dropped).toBe(7)
    expect(context.snapshotKey).toBe('t1:snapshot:posts:fr:list:1:20:abc')
    expect(getMetric('cache_tags_truncated_total', {})).toBeGreaterThanOrEqual(1)
  })

  it('stays quiet and complete when the payload fits', async () => {
    const db = createDb()

    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:de:list:1:20:abc', [
      'collection:c1',
      'entry:e1',
      'locale:de',
    ])

    expect(await rowCount(db, 't1:snapshot:posts:de:list:1:20:abc')).toBe(3)
    expect(eventsFor('cache_tags_truncated').length).toBe(0)
  })

  it('drops duplicate tags before the cap so a repeated tag cannot consume budget', async () => {
    const db = createDb()
    const tags = Array.from({ length: CACHE_TAG_STORE_MAX_TAGS + 50 }, () => 'collection:c1')

    await snapshotService.storeCacheTags(db, 't1:snapshot:posts:es:list:1:20:abc', tags)

    expect(await rowCount(db, 't1:snapshot:posts:es:list:1:20:abc')).toBe(1)
    expect(eventsFor('cache_tags_truncated').length).toBe(0)
  })
})
