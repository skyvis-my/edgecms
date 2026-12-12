import { Database as SQLite } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { expect, it, mock, spyOn } from 'bun:test'
import type { Database } from '@/database/db'
import { systemService } from './system.service'

it('reads exact counts with one indexed tenant query, including empty collections and legacy rows', async () => {
  const sqlite = new SQLite(':memory:')
  try {
    sqlite.exec(`
      CREATE TABLE collections(id TEXT PRIMARY KEY, tenantId TEXT);
      CREATE INDEX tenant_collections ON collections(tenantId);
      CREATE TABLE entries(collectionId TEXT, status TEXT, tenant_id TEXT);
      CREATE INDEX entry_status ON entries(collectionId, status);
      INSERT INTO collections VALUES ('1','a'), ('2','a'), ('3','b'), ('4','global');
      INSERT INTO entries VALUES ('1','published',NULL), ('1','draft','a'), ('3','published','a');
    `)
    const logQuery = mock((_sql: string, _params: unknown[]) => {})
    const db = drizzle(sqlite, { logger: { logQuery } }) as unknown as Database
    const prepare = spyOn(sqlite, 'prepare')
    expect(await systemService.getStats(db, 'a')).toEqual({ collections: 2, entries: 2, publishedEntries: 1 })
    expect(logQuery).toHaveBeenCalledTimes(1)
    const [sql, params] = logQuery.mock.calls[0]!
    const plan = sqlite.query('EXPLAIN QUERY PLAN ' + sql).all(...params as string[])
    expect(JSON.stringify(plan)).toMatch(/SEARCH entries USING COVERING INDEX entry_status/)
    expect(JSON.stringify(plan)).not.toMatch(/SCAN entries|CORRELATED/)
    expect(await systemService.getStats(db, 'b')).toEqual({ collections: 1, entries: 1, publishedEntries: 1 })
    expect(await systemService.getStats(db, '')).toEqual({ collections: 1, entries: 0, publishedEntries: 0 })
    expect(await systemService.getStats(db, 'missing')).toEqual({ collections: 0, entries: 0, publishedEntries: 0 })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(await systemService.getStats(db)).toEqual({ collections: 4, entries: 3, publishedEntries: 2 })
  } finally {
    sqlite.close()
  }
})
