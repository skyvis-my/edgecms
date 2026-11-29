/**
 * Round-2 migration proof tests (Findings 1, 2 and 4).
 *
 * All of these run the REAL migration files from apps/api/drizzle/migrations through a real SQLite
 * engine in filename order, the same order `wrangler d1 migrations apply` uses, with
 * `PRAGMA foreign_keys = ON` the way D1 runs. Nothing is stubbed or re-typed.
 *
 * Finding 1 is proven by driving the exact audited scenario: abort a migration file partway through
 * (so the schema change it contains has already landed and the file is NOT recorded in
 * `d1_migrations`), then re-run everything from that point. Before the 0033 split the retry died on
 * `duplicate column name: tenant_id`; test 2 below re-creates the old un-split shape to show the
 * assertion really is sensitive to the fix rather than vacuously passing.
 */
import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATIONS_DIR = join(import.meta.dir, '../../drizzle/migrations')
const NOW = '2026-11-29T00:00:00.000Z'

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
}

function fileNumber(f: string): number {
  return Number.parseInt(f.slice(0, 4), 10)
}

/**
 * Everything the runner would replay after `name` failed: `name` itself plus every later file.
 * Earlier files are NOT included because a file only stays out of `d1_migrations` if it failed —
 * a file that succeeded (e.g. the one-statement 0033_01..03 ALTERs) is recorded and never re-runs.
 */
function filesReplayedAfter(name: string): string[] {
  const files = migrationFiles()
  const at = files.indexOf(name)
  expect(at, `${name} not discovered in the migrations dir`).toBeGreaterThan(-1)
  return files.slice(at)
}

function freshDb(): Database {
  const db = new Database(':memory:')
  // D1 runs with FK enforcement on; without this the ON DELETE CASCADE under test never fires.
  db.exec('PRAGMA foreign_keys = ON;')
  return db
}

function apply(db: Database, file: string): void {
  db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
}

function applyAll(db: Database): void {
  for (const f of migrationFiles()) apply(db, f)
}

/** Statements of a migration file, comments stripped — used to simulate a mid-file abort. */
function statementsOf(file: string): string[] {
  return readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function applyStatements(db: Database, statements: string[]): void {
  for (const s of statements) db.exec(`${s};`)
}

function count(db: Database, sql: string): number {
  return (db.query(sql).get() as { n: number }).n
}

/**
 * FINDING 1 — a retry after a partially-applied 0033 must succeed.
 *
 * Scenario: 0000..0032 applied, columns added by 0033_01..03, then the backfill file aborts after
 * its 30th statement (a D1 duration timeout is the realistic cause). The file is therefore absent
 * from d1_migrations and the deploy runner re-applies it from statement 1.
 */
describe('Finding 1: 0033 retry after a mid-file abort', () => {
  test('0033_tenant_columns_backfill.sql contains no ALTER TABLE (only re-runnable statements)', () => {
    const sql = readFileSync(
      join(MIGRATIONS_DIR, '0033_tenant_columns_backfill.sql'),
      'utf8'
    )
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
    expect(sql.toUpperCase()).not.toContain('ADD COLUMN')
    // Every remaining statement must be replay-safe.
    for (const stmt of statementsOf('0033_tenant_columns_backfill.sql')) {
      const upper = stmt.toUpperCase()
      if (upper.startsWith('UPDATE')) expect(stmt).toContain('"tenant_id" IS NULL')
      else if (upper.startsWith('CREATE INDEX')) expect(upper).toContain('IF NOT EXISTS')
      else throw new Error(`unexpected non-replayable statement: ${stmt.slice(0, 60)}`)
    }
  })

  test('each split tenant-column migration is exactly one statement (single-statement atomicity)', () => {
    for (const f of [
      '0033_01_tenant_column_entries.sql',
      '0033_02_tenant_column_entry_versions.sql',
      '0033_03_tenant_column_cache_tags.sql',
    ]) {
      expect(statementsOf(f), `${f} must be one statement so a failure leaves nothing behind`).toHaveLength(1)
    }
    // Sort position is load-bearing: the columns must exist before the backfill runs.
    const files = migrationFiles()
    const backfill = files.indexOf('0033_tenant_columns_backfill.sql')
    expect(files.indexOf('0033_01_tenant_column_entries.sql')).toBeLessThan(backfill)
    expect(files.indexOf('0033_03_tenant_column_cache_tags.sql')).toBeLessThan(backfill)
    expect(files.indexOf('0033_01_tenant_column_entries.sql')).toBeGreaterThan(
      files.indexOf('0032_dedupe_unique_indexes.sql')
    )
  })

  test('re-running the tail from a partially-backfilled database does not fail', () => {
    const db = freshDb()
    for (const f of migrationFiles()) {
      if (fileNumber(f) <= 32) apply(db, f)
    }
    // Seed enough rows that the bounded batches actually do work.
    db.run(
      `INSERT INTO tenants (id, slug, name, localeCatalog, mediaAllowedMimeTypes, createdAt, updatedAt)
       VALUES ('t1','t1','T1','[]','[]',?,?)`,
      [NOW, NOW]
    )
    db.run(
      `INSERT INTO collections (id, tenantId, name, slug, fields, supportedLocales, createdAt, updatedAt)
       VALUES ('c1','t1','c1','c1','[]','["en"]',?,?)`,
      [NOW, NOW]
    )
    const insert = db.transaction(() => {
      for (let i = 0; i < 1200; i++) {
        db.run(
          `INSERT INTO entries (id, collectionId, slug, data, createdAt, updatedAt)
           VALUES (?, 'c1', ?, '{}', ?, ?)`,
          [`e${i}`, `e${i}-s`, NOW, NOW]
        )
      }
    })
    insert()

    apply(db, '0033_01_tenant_column_entries.sql')
    apply(db, '0033_02_tenant_column_entry_versions.sql')
    apply(db, '0033_03_tenant_column_cache_tags.sql')

    // Simulate the abort: the first two entries batches ran (2 x 500 rows), then the request died.
    const partial = statementsOf('0033_tenant_columns_backfill.sql').slice(0, 2)
    expect(partial.length).toBe(2)
    applyStatements(db, partial)
    const nullAfterAbort = count(db, 'SELECT COUNT(*) AS n FROM entries WHERE tenant_id IS NULL')
    expect(nullAfterAbort).toBe(200)

    // THE PROOF: the deploy runner retries from the top of the unrecorded file, then continues.
    expect(() => {
      for (const f of filesReplayedAfter('0033_tenant_columns_backfill.sql')) apply(db, f)
    }).not.toThrow()

    expect(count(db, 'SELECT COUNT(*) AS n FROM entries WHERE tenant_id IS NULL')).toBe(0)
    expect(
      count(db, 'SELECT COUNT(*) AS n FROM entries e JOIN collections c ON c.id = e.collectionId WHERE e.tenant_id != c.tenantId')
    ).toBe(0)
    db.close()
  })

  /**
   * The multi-statement files in this range must be replay-safe in their entirety. The three
   * one-statement 0033_0N ALTERs are deliberately NOT in this list: SQLite cannot make ADD COLUMN
   * conditional, so their re-entrancy comes from being a single atomic statement (test above) and
   * from filename tracking in `d1_migrations` — not from surviving a second execution.
   */
  const REPLAYABLE = [
    '0032_dedupe_unique_indexes.sql',
    '0033_tenant_columns_backfill.sql',
    '0034_dead_deliveries.sql',
    '0038_queue_hot_path_indexes.sql',
  ]

  test.each(REPLAYABLE)('re-applying %s from a fully-migrated database is a no-op', (file) => {
    const db = freshDb()
    applyAll(db)
    const before = {
      entries: count(db, 'SELECT COUNT(*) AS n FROM entries'),
      nullTenant: count(db, 'SELECT COUNT(*) AS n FROM entries WHERE tenant_id IS NULL'),
      tags: count(db, 'SELECT COUNT(*) AS n FROM cache_tags'),
      roles: count(db, 'SELECT COUNT(*) AS n FROM roles'),
      permissions: count(db, 'SELECT COUNT(*) AS n FROM permissions'),
      indexes: count(
        db,
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name IN ('entries_tenant_collection_idx','entry_versions_tenant_idx','cache_tags_tenant_idx','webhook_outbox_status_created_idx','schedule_intents_status_created_idx')"
      ),
    }
    expect(before.indexes).toBe(5)

    expect(() => apply(db, file)).not.toThrow()

    expect(count(db, 'SELECT COUNT(*) AS n FROM entries')).toBe(before.entries)
    expect(count(db, 'SELECT COUNT(*) AS n FROM entries WHERE tenant_id IS NULL')).toBe(
      before.nullTenant
    )
    expect(count(db, 'SELECT COUNT(*) AS n FROM cache_tags')).toBe(before.tags)
    expect(count(db, 'SELECT COUNT(*) AS n FROM roles')).toBe(before.roles)
    expect(count(db, 'SELECT COUNT(*) AS n FROM permissions')).toBe(before.permissions)
    db.close()
  })

  /**
   * Control test: proves the assertion above is sensitive to the fix. This is the pre-split shape
   * (a bare ALTER sharing a file with further work) replayed after a partial application.
   */
  test('an un-guarded ALTER TABLE ADD COLUMN does fail on retry — why the split was required', () => {
    const db = freshDb()
    for (const f of migrationFiles()) {
      if (fileNumber(f) <= 32) apply(db, f)
    }
    expect(() => {
      db.exec('ALTER TABLE "entries" ADD COLUMN "tenant_id" TEXT;')
      db.exec('ALTER TABLE "entries" ADD COLUMN "tenant_id" TEXT;')
    }).toThrow(/duplicate column name/i)

    // And SQLite/D1 offer no guarded alternative.
    expect(() =>
      db.exec('ALTER TABLE "entries" ADD COLUMN IF NOT EXISTS "zzz" TEXT;')
    ).toThrow()
    db.close()
  })
})

/**
 * FINDING 2 — 0032 must merge duplicate roles, not cascade-delete their grants.
 * Run with foreign_keys ON so permissions.role_id ... ON DELETE CASCADE (0021:17) really fires.
 */
describe('Finding 2: 0032 re-parents RBAC grants before the cascade', () => {
  function seed(db: Database): void {
    db.run(
      `INSERT INTO tenants (id, slug, name, localeCatalog, mediaAllowedMimeTypes, createdAt, updatedAt)
       VALUES ('t1','t1','T1','[]','[]',?,?)`,
      [NOW, NOW]
    )
    db.run(
      `INSERT INTO roles (id, tenant_id, name, created_at, updated_at)
       VALUES ('r-keep','t1','editor',?,?), ('r-dupe','t1','editor',?,?),
             ('r-other','t1','viewer',?,?)`,
      [NOW, NOW, NOW, NOW, NOW, NOW]
    )
    // Grants only the duplicate role had — the rows the old file destroyed.
    db.run(
      `INSERT INTO permissions (id, role_id, subject, action, conditions, created_at)
       VALUES
         ('p1','r-keep','entry:*','read',NULL,?),
         ('p2','r-keep','entry:*','publish',NULL,?),
         ('p3','r-dupe','asset:*','manage',NULL,?),
         ('p4','r-dupe','entry:*','publish','{"scope":"own"}',?),
         ('p5','r-dupe','entry:*','publish','{"scope":"own"}',?),
         ('p6','r-other','settings:*','manage',NULL,?)`,
      [NOW, NOW, NOW, NOW, NOW, NOW]
    )
  }

  test('duplicate-role grants survive onto the surviving role row', () => {
    const db = freshDb()
    for (const f of migrationFiles()) {
      if (fileNumber(f) <= 24) apply(db, f)
    }
    seed(db)

    // Pre-condition, stated so the test cannot silently be measuring nothing.
    expect(count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-dupe'")).toBe(3)
    // A grant on a role that is NOT part of a duplicate group: the regression target for the
    // scoped-NOT-IN trap in step 1b. It must never be touched.
    expect(count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-other'")).toBe(1)

    apply(db, '0032_dedupe_unique_indexes.sql')

    expect(count(db, "SELECT COUNT(*) AS n FROM roles WHERE id='r-dupe'")).toBe(0)
    expect(count(db, "SELECT COUNT(*) AS n FROM roles WHERE id='r-keep'")).toBe(1)
    // Nothing is left pointing at a deleted role.
    expect(
      count(
        db,
        'SELECT COUNT(*) AS n FROM permissions p LEFT JOIN roles r ON r.id = p.role_id WHERE r.id IS NULL'
      )
    ).toBe(0)
    // The two distinct grants p3 and p4 survive; p5 is the exact duplicate collapsed by 1b.
    expect(count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-keep'")).toBe(4)
    const grants = (
      db
        .query(
          "SELECT subject, action, COALESCE(conditions,'') AS conditions FROM permissions WHERE role_id='r-keep' ORDER BY id"
        )
        .all() as Array<{ subject: string; action: string; conditions: string }>
    ).map((g) => `${g.subject}:${g.action}:${g.conditions}`)
    expect(grants).toEqual([
      'entry:*:read:',
      'entry:*:publish:',
      'asset:*:manage:',
      'entry:*:publish:{"scope":"own"}',
    ])
    // Out-of-scope grants survive untouched.
    expect(
      count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-other'")
    ).toBe(1)
    expect(count(db, 'SELECT COUNT(*) AS n FROM permissions')).toBe(5)
    // The UNIQUE index is still established.
    expect(() =>
      db.run(
        `INSERT INTO roles (id, tenant_id, name, created_at, updated_at) VALUES ('r-x','t1','editor',?,?)`,
        [NOW, NOW]
      )
    ).toThrow()
    db.close()
  })

  test('0032 replay after a partial application does not fail or double-count grants', () => {
    const db = freshDb()
    for (const f of migrationFiles()) {
      if (fileNumber(f) <= 24) apply(db, f)
    }
    seed(db)

    // Abort after the roles DELETE: the file is unrecorded, so the runner replays it from statement 1.
    const stmts = statementsOf('0032_dedupe_unique_indexes.sql')
    const rolesIdx = stmts.findIndex((s) => /DELETE FROM "roles"/i.test(s))
    expect(rolesIdx).toBeGreaterThan(0)
    applyStatements(db, stmts.slice(0, rolesIdx + 1))
    expect(count(db, "SELECT COUNT(*) AS n FROM roles WHERE id='r-dupe'")).toBe(0)
    expect(count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-keep'")).toBe(4)

    expect(() => apply(db, '0032_dedupe_unique_indexes.sql')).not.toThrow()
    expect(count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-keep'")).toBe(4)
    expect(count(db, "SELECT COUNT(*) AS n FROM permissions WHERE role_id='r-other'")).toBe(1)
    expect(count(db, 'SELECT COUNT(*) AS n FROM permissions')).toBe(5)
    db.close()
  })

  test('no other 0032 DELETE target has a cascading child', () => {
    // Guard for audit claim 2(b): roles -> permissions is the ONLY cascade parent in 0032.
    const chain = new Database(':memory:')
    chain.exec('PRAGMA foreign_keys = ON;')
    applyAll(chain)
    const rows = chain
      .query(
        `SELECT m.name AS child, p."table" AS parent, p."on_delete" AS onDelete
           FROM sqlite_master m
           JOIN pragma_foreign_key_list(m.name) p
          WHERE m.type='table' AND p."on_delete"='CASCADE'
          ORDER BY parent, child`
      )
      .all() as Array<{ child: string; parent: string; onDelete: string }>
    const parentsOf = (parent: string) => rows.filter((r) => r.parent === parent).map((r) => r.child)
    expect(parentsOf('roles')).toEqual(['permissions'])
    for (const target of ['account', 'schema_snapshots', 'relations', 'asset_variants', 'cache_tags']) {
      expect(parentsOf(target), `${target} unexpectedly has a CASCADE child`).toEqual([])
    }
    chain.close()
  })
})

/** FINDING 4 — the new hot-queue indexes exist, have the intended columns, and are re-runnable. */
describe('Finding 4: 0038 hot-queue indexes', () => {
  test('creates (status, created_at) on both hot tables and replays cleanly', () => {
    const db = freshDb()
    applyAll(db)
    const expected: Record<string, string[]> = {
      webhook_outbox_status_created_idx: ['status', 'created_at'],
      schedule_intents_status_created_idx: ['status', 'created_at'],
    }
    for (const [name, cols] of Object.entries(expected)) {
      const info = db
        .query(`SELECT name, sql FROM sqlite_master WHERE type='index' AND name=?`)
        .get(name) as { name: string; sql: string } | null
      expect(info, `${name} missing`).not.toBeNull()
      const indexed = (db.query(`PRAGMA index_info('${name}')`).all() as Array<{ name: string }>).map(
        (r) => r.name
      )
      expect(indexed).toEqual(cols)
    }
    // The old next_attempt_at index is preserved, not replaced.
    for (const name of ['webhook_outbox_status_next_attempt_idx', 'schedule_intents_status_next_attempt_idx']) {
      expect(db.query(`SELECT name FROM sqlite_master WHERE type='index' AND name=?`).get(name)).not.toBeNull()
    }
    expect(() => apply(db, '0038_queue_hot_path_indexes.sql')).not.toThrow()
    db.close()
  })
})
