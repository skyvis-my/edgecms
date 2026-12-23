import { Database as Sqlite } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import type { Database } from '@/database/db'
import { ftsService } from '../../search/fts.service'

for (const migrated of [true, false]) {
  it(`keeps FTS reads read-only and tenant scoped (migrated=${migrated})`, async () => {
    const sqlite = new Sqlite(':memory:')
    const queries: string[] = []
    const db = drizzle(sqlite, { logger: { logQuery(sql) { queries.push(sql) } } }) as unknown as Database
    try {
      if (migrated) {
        sqlite.exec(readFileSync(new URL('../../../drizzle/migrations/0036_fts5_virtual_table.sql', import.meta.url), 'utf8'))
      }
      // R32 P2 (FORK-F5): reads EXISTS-join entries/collections — mirror the
      // published rows the sync leg indexes so the read can see them.
      sqlite.exec(`
        CREATE TABLE entries (id TEXT PRIMARY KEY, "collectionId" TEXT, status TEXT, publish_at TEXT, unpublish_at TEXT);
        CREATE TABLE collections (id TEXT, "tenantId" TEXT);
        INSERT INTO collections (id, "tenantId") VALUES ('fruit', 'a'), ('fruit', 'b');
        INSERT INTO entries (id, "collectionId", status) VALUES ('a', 'fruit', 'published'), ('b', 'fruit', 'published');
      `)
      expect(await ftsService.search(db, 'orchard', 'a')).toEqual([])
      if (migrated) {
        expect(queries).toHaveLength(1)
        expect(queries[0]).toMatch(/^\s*SELECT/i)
      } else {
        expect(sqlite.query("SELECT name FROM sqlite_master WHERE name = 'entries_fts'").get()).toBeNull()
      }

      for (const id of ['a', 'b']) {
        expect(await ftsService.syncPublishedEntry(db, {
          id, tenantId: id, collectionId: 'fruit', data: { title: 'Orchard' },
        })).toBe(true)
      }
      queries.length = 0
      for (const id of ['a', 'b']) {
        const hits = await ftsService.search(db, 'orch', id)
        expect(hits.map(hit => hit.entryId)).toEqual([id])
      }
      expect(queries).toHaveLength(2)
    } finally {
      sqlite.close()
    }
  })
}
