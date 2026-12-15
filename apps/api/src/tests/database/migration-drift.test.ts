import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { is } from 'drizzle-orm'
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core'
import * as schema from '@/database/schema'
import { createRealD1, listMigrationFiles, type RealD1Harness } from '../../../test-utils/real-d1'

/**
 * Migration-drift guard.
 *
 * Applies EVERY migration discovered at runtime (apps/api/drizzle/migrations/
 * *.sql, filename order) to a fresh real SQLite database, then compares the
 * resulting structure against the Drizzle schema definitions (read-only import
 * of @/database/schema). The invariant: everything the schema declares must
 * exist in the migrated database — a schema edit without a matching migration
 * (or a corrective migration that drops a still-declared object) is drift.
 *
 * Direction is schema -> DB so the guard is stable while the data-migrations
 * wave adds migrations (0032+) and raw-SQL-only tables: DB objects that are not
 * in the schema (e.g. dead_deliveries, backfilled tenant_id columns) are not
 * flagged, but any schema table/column/index missing from the DB is a failure
 * naming the specific object.
 *
 * Generic by construction: no hardcoded migration count, table list, or column
 * list — files and schema exports are discovered at runtime, so it works before
 * and after concurrent migration/schema changes land.
 *
 * Also re-applies the table-rebuild migrations to an already-migrated database
 * (see the second describe) — schema -> DB comparison alone cannot see a rebuild
 * that loses its indexes when the same file runs a second time.
 */

let harness: RealD1Harness

/** Same directory real-d1.ts applies from (real-d1.ts:37), resolved here for re-apply. */
const MIGRATIONS_DIR = fileURLToPath(new URL('../../../drizzle/migrations/', import.meta.url))

/** Schema tables discovered from the barrel export. */
function schemaTables() {
  return Object.values(schema as Record<string, unknown>)
    .filter((value): value is SQLiteTable => is(value, SQLiteTable))
    .map((table) => getTableConfig(table))
}

/** Migration files that rebuild a table through a `<name>_new` + RENAME swap. */
function rebuildMigrationFiles(): string[] {
  return listMigrationFiles(MIGRATIONS_DIR).filter((file) => {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
    return (
      /CREATE TABLE IF NOT EXISTS\s+"?\w+_new"?/i.test(sql) && /RENAME TO\s+"?\w+"?/i.test(sql)
    )
  })
}

async function applyFile(file: string): Promise<void> {
  await harness.db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
}

/** Identity of every persisted object, minus cosmetic fields (rootpage, sql text). */
async function dbObjects(): Promise<string[]> {
  const rows = (
    await harness.execute(
      "SELECT type, name, tbl_name FROM sqlite_master " +
        "WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','index','view','trigger') " +
        'ORDER BY type, name'
    )
  ).rows
  return rows.map((r) => `${r[0]} ${r[1]} on ${r[2]}`)
}

function missingTableViolations(dbTables: Set<string>): string[] {
  return schemaTables()
    .filter((cfg) => !dbTables.has(cfg.name))
    .map((cfg) => `table "${cfg.name}"`)
}

async function columnViolations(): Promise<string[]> {
  const violations: string[] = []
  for (const cfg of schemaTables()) {
    const info = await harness.execute(`PRAGMA table_info("${cfg.name}")`)
    // rows: [cid, name, type, notnull, dflt_value, pk]
    const dbCols = new Map(info.rows.map((r) => [String(r[1]).toLowerCase(), String(r[2]).toLowerCase()]))
    for (const col of cfg.columns) {
      const key = col.name.toLowerCase()
      const want = col.getSQLType().toLowerCase()
      if (!dbCols.has(key)) {
        violations.push(`${cfg.name}.${col.name} (column missing)`)
      } else if (dbCols.get(key) !== want) {
        violations.push(`${cfg.name}.${col.name} (type schema=${want} db=${dbCols.get(key)})`)
      }
    }
  }
  return violations
}

async function indexViolations(): Promise<string[]> {
  const violations: string[] = []
  for (const cfg of schemaTables()) {
    const list = await harness.execute(`PRAGMA index_list("${cfg.name}")`)
    // rows: [seq, name, unique, origin, partial]
    const dbIdx = new Map(list.rows.map((r) => [String(r[1]), Number(r[2])]))
    for (const ix of cfg.indexes) {
      const name = ix.config.name
      const wantUnique = ix.config.unique ? 1 : 0
      if (!dbIdx.has(name)) {
        violations.push(`${cfg.name}.${name} (index missing)`)
      } else if (dbIdx.get(name) !== wantUnique) {
        violations.push(`${cfg.name}.${name} (uniqueness schema=${wantUnique} db=${dbIdx.get(name)})`)
      }
    }
  }
  return violations
}

/**
 * Columns whose Drizzle schema must NOT claim a foreign key, because the
 * migration DDL that created them has no `REFERENCES` clause. Keyed `table.column`.
 *
 * This is the inverse of an allowlist: it pins the *documented model* to the
 * implemented one. If someone re-adds `.references()` to one of these columns
 * without landing a migration, the schema now asserts referential integrity D1
 * does not enforce — this test fails. If a migration later adds the real FK and
 * the column still appears here, that is also drift (the DB enforces something the
 * guard was told to forbid) and it fails too.
 *
 * Provenance for each entry:
 * - webhook_outbox.command_id — 0027_webhook_outbox.sql:9 creates ``command_id``
 *   text with no REFERENCES. Intended lifetime is "the outbox outlives its
 *   command", enforced by policy in outbox.repository.ts, not by the DB.
 * - schedule_intents.entry_id — 0031_schedule_intents.sql:4 creates
 *   `"entry_id" TEXT NOT NULL` with no REFERENCES. The omission is intentional: a
 *   RESTRICT FK would make entry hard-delete throw while an intent is open, and a
 *   CASCADE one would erase the very row the sweeper needs to re-issue a lost DO
 *   cancel (see the schema comment for the full reasoning).
 */
const FK_MUST_NOT_BE_DECLARED: ReadonlySet<string> = new Set([
  'webhook_outbox.command_id',
  'schedule_intents.entry_id',
])


/**
 * Every FK the Drizzle schema declares, read from the table configs.
 *
 * Column-level `.references()` surfaces on `getTableConfig(table).foreignKeys`
 * as ForeignKey objects (drizzle-orm 0.45.4), NOT on `column.foreignConfig`, so
 * this walks foreignKeys and resolves each reference() to its child column name.
 *
 * The DB side is read from the LIVE migrated database (`PRAGMA foreign_key_list`)
 * rather than trusted to the migration journal or to drizzle-kit having generated
 * the file: a hand-written migration that forgets the REFERENCES clause is exactly
 * the case this guard exists for.
 */
function declaredForeignKeys(): Array<{ key: string; table: string; column: string; onDelete: string }> {
  const out: Array<{ key: string; table: string; column: string; onDelete: string }> = []
  for (const cfg of schemaTables()) {
    for (const fk of cfg.foreignKeys ?? []) {
      const ref = fk.reference()
      for (const col of ref.columns) {
        out.push({
          key: `${cfg.name}.${col.name}`,
          table: cfg.name,
          column: col.name,
          onDelete: String(fk.onDelete ?? 'no action').toLowerCase(),
        })
      }
    }
  }
  return out
}

/** FK constraints actually present in the migrated DB, grouped by child column. */
async function liveForeignKeys(): Promise<Map<string, { targetTable: string; onDelete: string }>> {
  const map = new Map<string, { targetTable: string; onDelete: string }>()
  for (const cfg of schemaTables()) {
    const list = await harness.execute(`PRAGMA foreign_key_list("${cfg.name}")`)
    // rows: [id, seq, table, from, to, on_update, on_delete, match]
    for (const r of list.rows) {
      map.set(`${cfg.name}.${String(r[3])}`, {
        targetTable: String(r[2]),
        onDelete: String(r[6]).toLowerCase(),
      })
    }
  }
  return map
}

/**
 * Raw SQL text of every migration, in filename order — the authoritative record
 * of what DDL was actually shipped. Parsed directly rather than going through the
 * journal or drizzle-kit's notion of what it generated.
 */
function migrationSql(): Array<{ file: string; sql: string }> {
  return listMigrationFiles(MIGRATIONS_DIR).map((file) => ({
    file,
    sql: readFileSync(join(MIGRATIONS_DIR, file), 'utf8'),
  }))
}

/** Quote characters SQLite DDL may wrap an identifier in. */
const Q = '["`\x27]?'


/**
 * One column definition inside a CREATE TABLE body — `name <type ...> REFERENCES`.
 *
 * 0021_add_rbac_tables.sql writes its FKs inline this way, so a parser that only
 * understands table-level `FOREIGN KEY (col) REFERENCES` would report live drift
 * for constraints that do exist.
 */
function inlineColumnFk(column: string): RegExp {
  return new RegExp(`\\b${column}\\b[^,\\n]*(?:NOT\\s+NULL\\s+)?REFERENCES`, 'i')
}

/** Does any migration contain a REFERENCES clause targeting this child column? */
function migrationDeclaresFk(table: string, column: string): string | null {
  const tableLevel = new RegExp(
    `FOREIGN\\s+KEY\\s*\\(\\s*${Q}${column}${Q}\\s*\\)[^\\n]*REFERENCES`,
    'i'
  )
  const inline = inlineColumnFk(column)
  const create = new RegExp(`CREATE\\s+TABLE[^\\n]*${Q}${table}${Q}[\\s\\S]*?\\);`, 'i')
  // ALTER TABLE ... ADD COLUMN x ... REFERENCES y — SQLite only permits an inline
  // FK at table creation, but hand-written migrations have been known to try.
  const alter = new RegExp(
    `ALTER\\s+TABLE[^\\n]*${Q}${table}${Q}[^\\n]*ADD[^\\n]*${Q}${column}${Q}[^\\n]*REFERENCES`,
    'i'
  )
  for (const { file, sql } of migrationSql()) {
    // Only credit a REFERENCES clause inside this table's own CREATE TABLE body, so
    // a same-named column on an unrelated table in the same file cannot mask drift.
    const m = sql.match(create)
    if (m && (tableLevel.test(m[0]) || inline.test(m[0]))) return file
    if (alter.test(sql)) return file
  }
  return null
}

/**
 * The schema's FK declarations and the shipped migration DDL must agree.
 *
 * Two independent checks, so neither direction can drift silently:
 *  1. every `.references()` the schema declares must be backed by a REFERENCES
 *     clause in some migration AND exist as a live constraint in the migrated DB,
 *     with a matching ON DELETE action;
 *  2. every column listed in FK_MUST_NOT_BE_DECLARED must have neither a schema
 *     declaration nor a migration/DB constraint — so landing the real FK without
 *     retiring the entry is caught just as hard as declaring it without the FK.
 */
async function fkViolations(): Promise<string[]> {
  const live = await liveForeignKeys()
  const declared = new Map(declaredForeignKeys().map((d) => [d.key, d]))
  const violations: string[] = []

  for (const decl of declared.values()) {
    const srcFile = migrationDeclaresFk(decl.table, decl.column)
    const actual = live.get(decl.key)
    if (!srcFile) {
      violations.push(
        `${decl.key} declares .references(..., onDelete: '${decl.onDelete}') but NO migration DDL ` +
          'contains a FOREIGN KEY/REFERENCES clause for that column — the documented model asserts ' +
          'referential integrity the deployed schema never had. Land a migration or remove the declaration.'
      )
    }
    if (!actual) {
      violations.push(
        `${decl.key} declares .references(...) but the migrated database has no live FOREIGN KEY for ` +
          `that column${srcFile ? ` (migration ${srcFile} claims one)` : ''}.`
      )
    } else if (actual.onDelete !== decl.onDelete) {
      violations.push(
        `${decl.key} referential action drift: schema onDelete='${decl.onDelete}' db='${actual.onDelete}'`
      )
    }
  }

  for (const key of FK_MUST_NOT_BE_DECLARED) {
    const sep = key.indexOf('.')
    const table = key.slice(0, sep)
    const column = key.slice(sep + 1)
    const decl = declared.get(key)
    const srcFile = migrationDeclaresFk(table, column)
    const actual = live.get(key)
    if (!decl && !srcFile && !actual) continue
    const state = [
      decl ? `schema declares .references(onDelete: '${decl.onDelete}')` : null,
      srcFile ? `migration ${srcFile} has a REFERENCES clause` : null,
      actual ? `live DB enforces REFERENCES ${actual.targetTable} ON DELETE ${actual.onDelete}` : null,
    ].filter(Boolean)
    violations.push(
      `${key} is pinned by FK_MUST_NOT_BE_DECLARED as an application-enforced logical relationship ` +
        `with no DB foreign key, but now: ${state.join('; ')}. Either retire the pin (and document why ` +
        'the schema comment no longer needs it) or drop the FK you just added.'
    )
  }
  return violations
}

/** Count of FKs the live DB reports — guards against a vacuous probe. */
async function liveFkProbeCountAsync(): Promise<number> {
  return (await liveForeignKeys()).size
}
let liveFkProbeCache = -1
function liveFkProbeCount(): number {
  return liveFkProbeCache
}

beforeAll(async () => {
  harness = await createRealD1()
  liveFkProbeCache = await liveFkProbeCountAsync()
})

afterAll(() => {
  harness?.close()
})

describe('migration drift (schema -> migrated DB)', () => {
  it('discovers and applies migrations', async () => {
    const files = listMigrationFiles()
    expect(files.length).toBeGreaterThan(0)
    const tables = await harness.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
    )
    expect(tables.rows.length).toBeGreaterThan(0)
  })

  it('every schema table exists in the migrated database', async () => {
    const dbTables = new Set(
      (await harness.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) =>
        String(r[0])
      )
    )
    const missing = missingTableViolations(dbTables)
    expect(missing, `schema tables missing from migrations: ${missing.join(', ')}`).toEqual([])
  })

  it('every schema column exists with the declared SQL type', async () => {
    const violations = await columnViolations()
    expect(violations, `column drift:\n${violations.join('\n')}`).toEqual([])
  })

  it('every schema index exists with the declared uniqueness', async () => {
    const violations = await indexViolations()
    expect(violations, `index drift:\n${violations.join('\n')}`).toEqual([])
  })

  it('every schema-declared FK is enforced by the migrations or documented as absent', async () => {
    // Sanity: the guard itself must be reading real declarations, otherwise a
    // silent failure to enumerate them would make this test vacuously green.
    expect(declaredForeignKeys().length).toBeGreaterThan(0)
    expect(liveFkProbeCount()).toBeGreaterThan(0)
    const violations = await fkViolations()
    expect(violations, `foreign-key drift (schema declares constraints the DB never had):\n${violations.join('\n')}`).toEqual([])
  })

  it('migrated DB index names exactly match the latest drizzle snapshot (bidirectional)', async () => {
    const { readdirSync } = await import('node:fs')
    const metaDir = join(MIGRATIONS_DIR, 'meta')
    const snapshots = readdirSync(metaDir)
      .filter((name) => name.endsWith('_snapshot.json'))
      .sort()
    expect(snapshots.length).toBeGreaterThan(0)
    const latest = snapshots[snapshots.length - 1]!
    const snapshot = JSON.parse(readFileSync(join(metaDir, latest), 'utf8')) as {
      tables?: Record<string, { indexes?: Record<string, unknown> }>
    }
    const snapshotIndexes = new Set<string>()
    for (const table of Object.values(snapshot.tables ?? {})) {
      for (const indexName of Object.keys(table.indexes ?? {})) {
        snapshotIndexes.add(indexName)
      }
    }
    expect(snapshotIndexes.size).toBeGreaterThan(0)

    const dbIndexes = new Set(
      (
        await harness.execute(
          "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"
        )
      ).rows.map((r) => String(r[0]))
    )
    const dbOnly = [...dbIndexes].filter((name) => !snapshotIndexes.has(name)).sort()
    const snapshotOnly = [...snapshotIndexes].filter((name) => !dbIndexes.has(name)).sort()
    expect(
      { dbOnly, snapshotOnly },
      `index drift vs ${latest}: DB-only=${dbOnly.join(', ')} snapshot-only=${snapshotOnly.join(', ')}`
    ).toEqual({ dbOnly: [], snapshotOnly: [] })
  })
})

/**
 * Re-apply pass.
 *
 * wrangler tracks migrations by FILENAME, so a file is never re-run once it is
 * recorded — but an ABORTED file is re-run in full against a half-migrated
 * database. The hand-written table-rebuild migrations are the only ones whose
 * safety therefore depends on statement ordering (SQLite has no conditional DDL
 * and no atomic swap). Re-applying them to an already-migrated database must be
 * a no-op-shaped success: same objects, same declared columns/indexes, nothing
 * thrown. Per-cut-point interruption coverage lives in migration-reentry.test.ts.
 *
 * Scope is deliberately the rebuild files only. The Drizzle-generated ones use
 * bare CREATE TABLE / ALTER TABLE ADD COLUMN and are only safe because a
 * recorded file is never re-applied; re-applying the whole set is not a
 * property this repo has (or claims).
 */
describe('migration re-apply (table-rebuild files on an already-migrated DB)', () => {
  it('re-applying every rebuild migration changes nothing and leaves no drift', async () => {
    const files = rebuildMigrationFiles()
    expect(files.length, 'expected at least one *_new + RENAME rebuild migration').toBeGreaterThan(0)

    const objectsBefore = await dbObjects()
    for (const file of files) await applyFile(file)

    expect(await dbObjects(), 'sqlite_master objects changed after re-apply').toEqual(objectsBefore)
    const dbTables = new Set(
      (await harness.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) =>
        String(r[0])
      )
    )
    expect(missingTableViolations(dbTables)).toEqual([])
    expect(await columnViolations()).toEqual([])
    expect(await indexViolations()).toEqual([])
  })
})