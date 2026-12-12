import { Database as SQLite } from 'bun:sqlite'
import { afterEach, expect, it, mock } from 'bun:test'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { ragService } from './rag.service'
import { createDeterministicEmbedding } from './embedding'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

it('skips paid embedding and D1 reads when publishing without an index', async () => {
  const select = mock(() => { throw new Error('unexpected D1 call') })
  expect(await ragService.indexPublishedEntry({ select } as unknown as Database, undefined, 'e', 'a')).toBe(false)
  expect(select).not.toHaveBeenCalled()
})

it('uses one scoped, published-only DB pool with no model call when Vectorize cannot query', async () => {
  const sqlite = new SQLite(':memory:')
  const logQuery = mock((_query: string) => {})
  const db = drizzle(sqlite, { logger: { logQuery } }) as unknown as Database
  const fetchModel = mock(async () => Response.json({ result: { data: [Array(768).fill(1)] } }))
  globalThis.fetch = fetchModel as unknown as typeof fetch
  const env = { CF_API_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: 'a', ASSET_VECTORS: {} } as unknown as Env
  try {
    sqlite.exec(`
      CREATE TABLE collections(id TEXT PRIMARY KEY, tenantId TEXT, slug TEXT);
      INSERT INTO collections VALUES ('c1','a','posts'),('c2','b','posts'),('c3','a','other');
      CREATE TABLE entries(id TEXT PRIMARY KEY, collectionId TEXT, slug TEXT, status TEXT, data TEXT,
        publish_at TEXT, unpublish_at TEXT, createdAt INTEGER, updatedAt TEXT, version INTEGER, tenant_id TEXT);
      WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<501)
      INSERT INTO entries(id,collectionId,status,data,createdAt)
        SELECT 'e'||n,'c1','published',CASE WHEN n<=2 THEN '{"title":"match"}' ELSE '{"title":"other"}' END,n FROM series;
      INSERT INTO entries(id,collectionId,status,data,createdAt,publish_at,unpublish_at) VALUES
        ('foreign','c2','published','{"title":"match"}',502,NULL,NULL),
        ('other','c3','published','{"title":"match"}',503,NULL,NULL),
        ('expired','c1','published','{"title":"match"}',504,NULL,'2001-01-01'),
        ('future','c1','published','{"title":"match"}',505,'2999-01-01',NULL),
        ('draft','c1','draft','{"title":"match"}',506,NULL,NULL);
    `)
    const input = { db, env, tenantId: 'a', collectionSlug: 'posts', query: 'match match', limit: 1 }
    const result = await ragService.searchRag(input)
    expect(fetchModel).not.toHaveBeenCalled()
    expect(result).toEqual([{ entryId: 'e2', collectionSlug: 'posts', title: 'match', snippet: 'match match', score: 1 }])
    expect(logQuery).toHaveBeenCalledTimes(1)
    expect(logQuery.mock.calls[0]?.[0]).not.toMatch(/offset|count\(/i)
    expect(await ragService.searchRag({ ...input, collectionSlug: 'missing' })).toEqual([])
    // Equal scores retain the existing newest-first order.
    expect((await ragService.searchRag({ ...input, query: 'other other', limit: 2 })).map(r => r.entryId))
      .toEqual(['e501', 'e500'])
  } finally {
    sqlite.close()
  }
})

it('keeps deterministic six-decimal vectors byte-identical for sparse and dense inputs', () => {
  for (const text of ['', 'a', '多数😀'.repeat(80), 'A'.repeat(2048),
    Array.from({ length: 2560 }, (_, i) => String.fromCharCode(i * 1897)).join('')]) {
    const previous = Array<number>(768).fill(0)
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      const index = (code * 31 + i) % 768
      previous[index] = (previous[index]! + code / 255) % 1
    }
    const norm = Math.sqrt(previous.reduce((sum, value) => sum + value * value, 0)) || 1
    expect(createDeterministicEmbedding(text)).toEqual(previous.map(v => Number((v / norm).toFixed(6))))
  }
})
