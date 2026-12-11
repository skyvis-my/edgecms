/**
 * Regression tests for the wave-20261129 data-migrations fixes.
 *
 * Covers:
 *  - all migrations (0000..0034) apply cleanly on a fresh SQLite DB
 *  - 0032 dedupes conflict keys (keep MIN(rowid)) where 0025/0026 would abort,
 *    and the UNIQUE indexes are enforced afterwards
 *  - 0033 adds nullable tenant_id columns and backfills them from collections
 *    across multiple bounded batches (>500 rows)
 *  - 0034 creates dead_deliveries with the exact jobs-agent column contract
 *  - the journal guard fails closed on the current drift and passes on a
 *    consistent fixture
 *  - fail-open 'global' Drizzle defaults are removed from the five audited tables
 *
 * Uses bun:sqlite (in-memory) — no external deps. Migrations are executed in
 * filename order, exactly like `wrangler d1 migrations apply`.
 */
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMigrationJournal } from '../../drizzle/check-migration-journal.mjs'

const MIGRATIONS_DIR = join(import.meta.dir, '../../drizzle/migrations')

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
}

function apply(db: Database, file: string): void {
  db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
}

function applyUpTo(db: Database, maxIdx: number): void {
  for (const f of migrationFiles()) {
    if (Number.parseInt(f.slice(0, 4), 10) <= maxIdx) apply(db, f)
  }
}

function freshDb(): Database {
  const db = new Database(':memory:')
  db.exec('PRAGMA foreign_keys = ON;')
  return db
}

const NOW = '2026-11-29T00:00:00.000Z'

function seedCollection(db: Database, id: string, tenantId: string): void {
  db.run(
    `INSERT INTO collections (id, tenantId, name, slug, fields, supportedLocales, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, '[]', '["en"]', ?, ?)`,
    [id, tenantId, id, `${id}-slug`, NOW, NOW]
  )
}

function seedEntry(db: Database, id: string, collectionId: string): void {
  db.run(
    `INSERT INTO entries (id, collectionId, slug, data, createdAt, updatedAt)
     VALUES (?, ?, ?, '{}', ?, ?)`,
    [id, collectionId, `${id}-slug`, NOW, NOW]
  )
}

describe('migration chain', () => {
  test('all migrations apply cleanly on a fresh DB in filename order', () => {
    const db = freshDb()
    for (const f of migrationFiles()) apply(db, f)

    // dead_deliveries contract (jobs agent writes these exact columns via raw
    // SQL; tenant_id added by 0037 as a nullable materialization of
    // payload.tenantId for indexable tenant scoping — legacy raw inserts
    // without it must keep working).
    const cols = db
      .query(`PRAGMA table_info('dead_deliveries')`)
      .all() as Array<{ name: string; type: string; notnull: number }>
    expect(cols.map((c) => c.name)).toEqual([
      'id',
      'queue',
      'payload',
      'error',
      'attempts',
      'created_at',
      'tenant_id',
    ])
    expect(cols.map((c) => c.type)).toEqual([
      'TEXT',
      'TEXT',
      'TEXT',
      'TEXT',
      'INTEGER',
      'INTEGER',
      'TEXT',
    ])
    expect(cols.find((c) => c.name === 'created_at')?.notnull).toBe(1)
    expect(cols.find((c) => c.name === 'error')?.notnull).toBe(0)
    expect(cols.find((c) => c.name === 'attempts')?.notnull).toBe(0)
    expect(cols.find((c) => c.name === 'tenant_id')?.notnull).toBe(0)
    // raw insert with exactly the contracted columns works
    db.run(
      `INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at)
       VALUES ('d1', 'webhooks', '{}', 'boom', 5, 1764374400000)`
    )

    // tenant columns exist and are nullable
    for (const t of ['entries', 'entry_versions', 'cache_tags']) {
      const info = db.query(`PRAGMA table_info('${t}')`).all() as Array<{
        name: string
        notnull: number
      }>
      const tenant = info.find((c) => c.name === 'tenant_id')
      expect(tenant).toBeDefined()
      expect(tenant?.notnull).toBe(0)
    }

    // unique indexes from 0032 exist and are UNIQUE
    const uniques = [
      'account_provider_account_unique',
      'schema_snapshots_tenant_version_unique',
      'roles_tenant_name_unique',
      'relations_one_to_one_unique',
      'asset_variants_asset_variant_format_unique',
      'cache_tags_tag_snapshot_idx',
    ]
    for (const name of uniques) {
      const row = db
        .query(`SELECT sql FROM sqlite_master WHERE type='index' AND name=?`)
        .get(name) as { sql: string } | null
      expect(row?.sql).toContain('UNIQUE')
    }
    db.close()
  })
})

describe('0032 dedupe before UNIQUE indexes', () => {
  function seedDuplicates(db: Database): void {
    // parents required by FKs
    db.run(
      `INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES ('u1','U','u1@x.test',0,0)`
    )
    db.run(
      `INSERT INTO tenants (id, slug, name, localeCatalog, mediaAllowedMimeTypes, createdAt, updatedAt)
       VALUES ('t1','t1','T1','[]','[]',?,?)`,
      [NOW, NOW]
    )
    seedCollection(db, 'c1', 't1')
    seedEntry(db, 'e1', 'c1')
    seedEntry(db, 'e2', 'c1')
    seedEntry(db, 'e3', 'c1')
    seedEntry(db, 'e4', 'c1')
    db.run(
      `INSERT INTO assets (id, tenant_id, filename, mime_type, size, original_key, created_at, updated_at)
       VALUES ('a1','t1','f.png','image/png',1,'k1',?,?)`,
      [NOW, NOW]
    )

    // duplicate conflict keys (insertion order = rowid order; first must survive)
    db.run(
      `INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt)
       VALUES ('acc1','gh-1','github','u1',0,0), ('acc2','gh-1','github','u1',0,0)`
    )
    db.run(
      `INSERT INTO roles (id, tenant_id, name, created_at, updated_at)
       VALUES ('r1','t1','editor',?,?), ('r2','t1','editor',?,?)`,
      [NOW, NOW, NOW, NOW]
    )
    db.run(
      `INSERT INTO schema_snapshots (id, tenant_id, schema_version, created_at)
       VALUES ('s1','t1',1,?), ('s2','t1',1,?)`,
      [NOW, NOW]
    )
    const rel = (id: string, src: string, tgt: string, type: string, field: string) =>
      db.run(
        `INSERT INTO relations (id, sourceEntryId, targetEntryId, sourceCollectionId, targetCollectionId, relationType, fieldName, createdAt, updatedAt)
         VALUES (?, ?, ?, 'c1', 'c1', ?, ?, ?, ?)`,
        [id, src, tgt, type, field, NOW, NOW]
      )
    // one-to-one conflict on (sourceEntryId, fieldName); distinct targets so
    // the pre-existing (source,target,field) unique is not violated.
    rel('rel1', 'e1', 'e2', 'one-to-one', 'author')
    rel('rel2', 'e1', 'e3', 'one-to-one', 'author')
    // many-to-many rows share the (source, field) key but are NOT in the
    // partial unique index; distinct targets keep the pre-existing
    // (source,target,field) unique satisfied.
    rel('rel3', 'e2', 'e3', 'many-to-many', 'tags')
    rel('rel4', 'e2', 'e4', 'many-to-many', 'tags')
    db.run(
      `INSERT INTO asset_variants (id, asset_id, variant, format, object_key, created_at)
       VALUES ('v1','a1','thumb','webp','k1',?), ('v2','a1','thumb','webp','k2',?)`,
      [NOW, NOW]
    )
    db.run(
      `INSERT INTO cache_tags (id, tag, snapshotKey, createdAt)
       VALUES ('ct1','collection:c1','key1',?), ('ct2','collection:c1','key1',?), ('ct3','locale:en','key1',?)`,
      [NOW, NOW, NOW]
    )
  }

  test('0025 aborts on duplicates; 0032 keeps exactly MIN(rowid) per key and enforces uniqueness', () => {
    const db = freshDb()
    applyUpTo(db, 24)
    seedDuplicates(db)

    // The audited hazard: 0025 creates UNIQUE indexes without dedupe.
    expect(() => apply(db, '0025_perf_and_atomic_indexes.sql')).toThrow()

    // Corrective migration applies cleanly and dedupes.
    apply(db, '0032_dedupe_unique_indexes.sql')

    const ids = (sql: string) =>
      (db.query(sql).all() as Array<{ id: string }>).map((r) => r.id)
    expect(ids(`SELECT id FROM account WHERE providerId='github' AND accountId='gh-1'`)).toEqual(['acc1'])
    expect(ids(`SELECT id FROM roles WHERE tenant_id='t1' AND name='editor'`)).toEqual(['r1'])
    expect(ids(`SELECT id FROM schema_snapshots WHERE tenant_id='t1' AND schema_version=1`)).toEqual(['s1'])
    expect(ids(`SELECT id FROM relations WHERE relationType='one-to-one'`)).toEqual(['rel1'])
    // many-to-many rows are untouched by the partial-index dedupe
    expect(ids(`SELECT id FROM relations WHERE relationType='many-to-many' ORDER BY id`)).toEqual(['rel3', 'rel4'])
    expect(ids(`SELECT id FROM asset_variants WHERE asset_id='a1' AND variant='thumb' AND format='webp'`)).toEqual(['v1'])
    expect(ids(`SELECT id FROM cache_tags WHERE tag='collection:c1' AND snapshotKey='key1'`)).toEqual(['ct1'])
    expect((db.query(`SELECT COUNT(*) AS n FROM cache_tags`).get() as { n: number }).n).toBe(2)

    // Uniqueness is now enforced at the DB layer.
    expect(() =>
      db.run(
        `INSERT INTO account (id, accountId, providerId, userId, createdAt, updatedAt)
         VALUES ('acc3','gh-1','github','u1',0,0)`
      )
    ).toThrow()
    expect(() =>
      db.run(
        `INSERT INTO roles (id, tenant_id, name, created_at, updated_at) VALUES ('r3','t1','editor',?,?)`,
        [NOW, NOW]
      )
    ).toThrow()
    expect(() =>
      db.run(
        `INSERT INTO schema_snapshots (id, tenant_id, schema_version, created_at) VALUES ('s3','t1',1,?)`,
        [NOW]
      )
    ).toThrow()
    expect(() =>
      db.run(
        `INSERT INTO relations (id, sourceEntryId, targetEntryId, sourceCollectionId, targetCollectionId, relationType, fieldName, createdAt, updatedAt)
         VALUES ('rel5','e1','e2','c1','c1','one-to-one','author',?,?)`,
        [NOW, NOW]
      )
    ).toThrow()
    expect(() =>
      db.run(
        `INSERT INTO asset_variants (id, asset_id, variant, format, object_key, created_at)
         VALUES ('v3','a1','thumb','webp','k3',?)`,
        [NOW]
      )
    ).toThrow()
    expect(() =>
      db.run(
        `INSERT INTO cache_tags (id, tag, snapshotKey, createdAt) VALUES ('ct4','collection:c1','key1',?)`,
        [NOW]
      )
    ).toThrow()

    // The rest of the chain (including the original 0025/0026) converges
    // cleanly after the fix — IF NOT EXISTS guards make them no-ops.
    for (const f of migrationFiles()) {
      const idx = Number.parseInt(f.slice(0, 4), 10)
      if (idx >= 25 && idx !== 32) apply(db, f)
    }
    // cache_tags index must still be UNIQUE after 0025 re-runs
    const row = db
      .query(`SELECT sql FROM sqlite_master WHERE type='index' AND name='cache_tags_tag_snapshot_idx'`)
      .get() as { sql: string }
    expect(row.sql).toContain('UNIQUE')
    db.close()
  })
})

describe('0033 tenant columns + bounded backfill', () => {
  test('backfills entries/entry_versions/cache_tags from collections across batch boundaries', () => {
    const db = freshDb()
    applyUpTo(db, 32)

    seedCollection(db, 'c1', 't1')
    seedCollection(db, 'c2', 't2')
    // 1200 entries > 500-row batch size: exercises multiple batches.
    const insertMany = db.transaction(() => {
      for (let i = 0; i < 1200; i++) {
        const cid = i % 2 === 0 ? 'c1' : 'c2'
        seedEntry(db, `e${i}`, cid)
        db.run(
          `INSERT INTO entry_versions (id, entryId, version, createdAt) VALUES (?, ?, 1, ?)`,
          [`ev${i}`, `e${i}`, NOW]
        )
      }
      db.run(
        `INSERT INTO cache_tags (id, tag, snapshotKey, createdAt) VALUES
         ('ct1','collection:c1','keyA',?), ('ct2','collection:c2','keyB',?),
         ('ct3','entry:e0','keyA',?), ('ct4','entry:e1','keyB',?),
         ('ct5','locale:en','keyA',?)`,
        [NOW, NOW, NOW, NOW, NOW]
      )
    })
    insertMany()

    // 0033_01..03 add the columns (one ALTER per file, round-2 Finding 1); 0033 backfills them.
    apply(db, '0033_01_tenant_column_entries.sql')
    apply(db, '0033_02_tenant_column_entry_versions.sql')
    apply(db, '0033_03_tenant_column_cache_tags.sql')
    apply(db, '0033_tenant_columns_backfill.sql')
    apply(db, '0034_dead_deliveries.sql')

    // every entry/version row backfilled, and to the CORRECT tenant
    expect(
      (db.query(`SELECT COUNT(*) AS n FROM entries WHERE tenant_id IS NULL`).get() as { n: number }).n
    ).toBe(0)
    expect(
      (
        db
          .query(
            `SELECT COUNT(*) AS n FROM entries e JOIN collections c ON c.id = e.collectionId WHERE e.tenant_id != c.tenantId`
          )
          .get() as { n: number }
      ).n
    ).toBe(0)
    expect(
      (
        db
          .query(
            `SELECT COUNT(*) AS n FROM entry_versions v JOIN entries e ON e.id = v.entryId WHERE v.tenant_id IS NULL OR v.tenant_id != e.tenant_id`
          )
          .get() as { n: number }
      ).n
    ).toBe(0)
    // id-based cache tags resolved; unmatchable tags converge to explicit
    // 'global' so the bounded backfill cannot starve on permanently-NULL rows
    expect(
      (
        db
          .query(
            `SELECT tenant_id FROM cache_tags WHERE tag='collection:c1'`
          )
          .get() as { tenant_id: string }
      ).tenant_id
    ).toBe('t1')
    expect(
      (db.query(`SELECT tenant_id FROM cache_tags WHERE tag='entry:e1'`).get() as { tenant_id: string })
        .tenant_id
    ).toBe('t2')
    expect(
      (db.query(`SELECT tenant_id FROM cache_tags WHERE tag='locale:en'`).get() as { tenant_id: string })
        .tenant_id
    ).toBe('global')
    for (const table of ['entries', 'entry_versions', 'cache_tags']) {
      expect(
        (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id IS NULL`).get() as { n: number }).n
      ).toBe(0)
    }

    for (const name of [
      'entries_tenant_collection_idx',
      'entry_versions_tenant_idx',
      'cache_tags_tenant_idx',
    ]) {
      expect(
        db.query(`SELECT name FROM sqlite_master WHERE type='index' AND name=?`).get(name)
      ).not.toBeNull()
    }
    db.close()
  })
})

describe('journal guard (item 1)', () => {
  function fixture(files: string[], entries: Array<{ idx: number; tag: string }>): string {
    const dir = mkdtempSync(join(tmpdir(), 'edgecms-journal-'))
    mkdirSync(join(dir, 'meta'))
    for (const f of files) writeFileSync(join(dir, f), 'SELECT 1;')
    writeFileSync(
      join(dir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: entries.map((e) => ({ ...e, version: '6', when: 0, breakpoints: true })),
      })
    )
    return dir
  }

  test('passes on the reconciled repo state (bridge snapshot + frozen duplicate sets)', () => {
    const { ok, errors, warnings } = checkMigrationJournal(MIGRATIONS_DIR)
    expect(ok).toBe(true)
    expect(errors).toEqual([])
    expect(warnings.some((w: string) => w.includes('documented duplicate migration prefix 0006'))).toBe(true)
    expect(warnings.some((w: string) => w.includes('documented duplicate migration prefix 0033'))).toBe(true)
  })

  test('passes when journal exactly matches SQL files', () => {
    const dir = fixture(['0000_a.sql', '0001_b.sql'], [
      { idx: 0, tag: '0000_a' },
      { idx: 1, tag: '0001_b' },
    ])
    expect(checkMigrationJournal(dir).ok).toBe(true)
  })

  test('fails on hand-numbered file beyond the journal', () => {
    const dir = fixture(['0000_a.sql', '0001_b.sql'], [{ idx: 0, tag: '0000_a' }])
    const { ok, errors } = checkMigrationJournal(dir)
    expect(ok).toBe(false)
    expect(errors.some((e: string) => e.includes('0001_b'))).toBe(true)
  })

  test('fails on duplicate numeric prefixes', () => {
    const dir = fixture(['0000_a.sql', '0000_b.sql'], [
      { idx: 0, tag: '0000_a' },
      { idx: 1, tag: '0000_b' },
    ])
    expect(checkMigrationJournal(dir).ok).toBe(false)
  })

  test('fails on journal entry without a SQL file', () => {
    const dir = fixture(['0000_a.sql'], [
      { idx: 0, tag: '0000_a' },
      { idx: 1, tag: '0001_missing' },
    ])
    expect(checkMigrationJournal(dir).ok).toBe(false)
  })
})

describe('fail-closed tenant defaults (item 3)', () => {
  // Source-level contract check (dependency-free: drizzle-orm is not
  // installed in this environment and bun install is out of scope).
  const SCHEMA_DIR = join(import.meta.dir, 'schema')
  const source = (f: string) => readFileSync(join(SCHEMA_DIR, f), 'utf8')

  test('audited tables no longer default tenantId at the Drizzle layer', () => {
    const audited: Array<[string, string]> = [
      ['collections.schema.ts', "tenantId: text('tenantId').notNull()"],
      ['assets.schema.ts', "tenantId: text('tenant_id').notNull()"],
      ['relations.schema.ts', "tenantId: text('tenantId').notNull()"],
      ['webhooks.schema.ts', "tenantId: text('tenant_id').notNull()"],
      ['schema-snapshots.schema.ts', "tenantId: text('tenant_id').notNull()"],
    ]
    for (const [file, decl] of audited) {
      const src = source(file)
      expect(src).toContain(decl)
      // the tenantId declaration must not carry a default
      const line = src.split('\n').find((l) => l.includes('tenantId: text('))
      expect(line).toBeDefined()
      expect(line).not.toContain('.default(')
    }
  })

  test('new tenant columns are declared nullable without default (bounded backfill residual)', () => {
    for (const file of ['entries.schema.ts', 'cache.schema.ts']) {
      const src = source(file)
      const lines = src.split('\n').filter((l) => l.includes("tenantId: text('tenant_id')"))
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        expect(line).not.toContain('.notNull()')
        expect(line).not.toContain('.default(')
      }
    }
    // entries.schema.ts declares it for both entries and entry_versions
    expect(
      source('entries.schema.ts').split('\n').filter((l) => l.includes("tenantId: text('tenant_id')"))
        .length
    ).toBe(2)
  })

  test('dead_deliveries schema matches the jobs-agent raw-SQL contract', () => {
    const src = source('dead-deliveries.schema.ts')
    expect(src).toContain("sqliteTable(\n  'dead_deliveries'")
    expect(src).toContain("id: text('id').primaryKey().notNull()")
    expect(src).toContain("queue: text('queue').notNull()")
    expect(src).toContain("payload: text('payload').notNull()")
    expect(src).toContain("error: text('error')")
    expect(src).toContain("attempts: integer('attempts')")
    expect(src).toContain("createdAt: integer('created_at').notNull()")
    expect(source('index.ts')).toContain("export * from './dead-deliveries.schema'")
  })
})