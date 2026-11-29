import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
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
 */

let harness: RealD1Harness

/** Schema tables discovered from the barrel export. */
function schemaTables() {
  return Object.values(schema as Record<string, unknown>)
    .filter((value): value is SQLiteTable => is(value, SQLiteTable))
    .map((table) => getTableConfig(table))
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
    const missing = schemaTables()
      .filter((cfg) => !dbTables.has(cfg.name))
      .map((cfg) => `table "${cfg.name}"`)
    expect(missing, `schema tables missing from migrations: ${missing.join(', ')}`).toEqual([])
  })

  it('every schema column exists with the declared SQL type', async () => {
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
    expect(violations, `column drift:\n${violations.join('\n')}`).toEqual([])
  })

  it('every schema index exists with the declared uniqueness', async () => {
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
          violations.push(
            `${cfg.name}.${name} (uniqueness schema=${wantUnique} db=${dbIdx.get(name)})`
          )
        }
      }
    }
    expect(violations, `index drift:\n${violations.join('\n')}`).toEqual([])
  })
})