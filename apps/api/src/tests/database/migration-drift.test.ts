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

beforeAll(async () => {
  harness = await createRealD1()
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