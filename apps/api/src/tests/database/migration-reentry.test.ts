import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRealD1, listMigrationFiles, type RealD1Harness } from '../../../test-utils/real-d1'

/**
 * Migration re-entrancy guard for the hand-written table-rebuild migrations.
 *
 * Production contract (see 0033_02_tenant_column_entry_versions.sql:8-16):
 * `wrangler d1 migrations apply` tracks progress by FILENAME and wraps each file
 * in one implicit transaction, and SQLite has no conditional DDL. So a file is
 * recorded only when it completes: any interruption inside a multi-statement
 * rebuild file means the WHOLE file is applied again against a half-migrated
 * database. Re-entrancy therefore has to hold per interruption point, which is
 * what this file measures — not whether individual statements spell IF NOT EXISTS.
 *
 * For every statement cut point of a rebuild file we build the database up to
 * that file, seed rows, apply the first `cut` statements, abandon the run, then
 * re-apply the complete file plus the rest of the set. The result must be
 * structurally identical to an uninterrupted run, with no stranded rows.
 *
 * Harness honesty: each statement goes through its own `db.exec()` (=> one
 * `executeMultiple` per statement, real-d1.ts:342-347). We deliberately avoid
 * `db.batch()`, whose BEGIN/COMMIT wrapper (real-d1.ts:247-257) is atomic in a
 * way production D1 is not; a per-statement exec is the less atomic, harder
 * model, so a pass here is not an artifact of the harness.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../drizzle/migrations/', import.meta.url))
const FILES = listMigrationFiles(MIGRATIONS_DIR)

/** Rebuild migrations: they copy a table into `<name>_new`, then drop + rename. */
const REBUILD_FILES = [
  '0036_r2_gc_tenant_unique.sql',
  '0037_dead_deliveries_tenant_id.sql',
]

/**
 * Split a migration file into the statements a mid-file abort can land between.
 * `--> statement-breakpoint` is a SQL line comment (real-d1.ts:112-114), so both
 * breakpoint-delimited and plain multi-statement files reduce to the same rule:
 * strip comment lines, split on semicolons. No statement in these files embeds a
 * semicolon inside a string literal, so a literal split is sound here.
 */
function splitStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => `${s};`)
}

/**
 * The manual recovery SQL a rebuild file promises in its header (0033_02 style).
 * Pulled from the comments rather than hardcoded, so the test proves the file's
 * own instructions and not an assumption written here.
 */
function recoveryStatements(sql: string): string[] {
  return sql
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('--'))
    .map((line) => line.replace(/^--\s*/, '').trim())
    .filter((line) => /^ALTER TABLE\s+".*_new"\s+RENAME\s+TO\s+"[^"]+";$/i.test(line))
}

async function openEmpty(): Promise<RealD1Harness> {
  return createRealD1({ migrationsDir: MIGRATIONS_DIR, migrate: false })
}

/** Index of the first rebuild migration; anything before it is the pre-rebuild schema. */
function rebuildStart(): number {
  const first = REBUILD_FILES[0]
  const idx = first === undefined ? -1 : FILES.indexOf(first)
  if (idx < 0) throw new Error(`no rebuild migration discovered in ${MIGRATIONS_DIR}`)
  return idx
}

/** Table holding the migrated rows once the live table has been dropped. */
function strandedTable(dropStatement: RegExpExecArray | null): string {
  const target = dropStatement?.[1]
  if (!target) throw new Error('unreadable DROP TABLE target')
  return `${target}_new`
}

function scalar(result: { rows: unknown[][] }): number {
  const row = result.rows[0]
  return Number(row ? row[0] : null)
}

async function execFile(harness: RealD1Harness, file: string): Promise<void> {
  await harness.db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
}

async function execFiles(harness: RealD1Harness, files: string[]): Promise<void> {
  for (const file of files) await execFile(harness, file)
}

/** Structural fingerprint of the whole database: objects, columns, indexes, rows. */
async function fingerprint(harness: RealD1Harness): Promise<Record<string, unknown>> {
  const objects = (
    await harness.execute(
      "SELECT type, name, tbl_name FROM sqlite_master " +
        "WHERE name NOT LIKE 'sqlite_%' AND type IN ('table','index','view','trigger') " +
        'ORDER BY type, name'
    )
  ).rows.map((r) => `${r[0]} ${r[1]} on ${r[2]}`)

  const tables = (
    await harness.execute(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
  ).rows.map((r) => String(r[0]))

  const shape: string[] = []
  const counts: string[] = []
  for (const table of tables) {
    const cols = (await harness.execute(`PRAGMA table_info("${table}")`)).rows.map(
      // [cid, name, type, notnull, dflt_value, pk] — the full contract, unlike the
      // name/type-only comparison in migration-drift.test.ts:67-84.
      (r) => `${r[1]}:${r[2]}:notnull=${r[3]}:default=${r[4]}:pk=${r[5]}`
    )
    const indexList = (await harness.execute(`PRAGMA index_list("${table}")`)).rows
    const indexes: string[] = []
    for (const r of indexList) {
      const name = String(r[1])
      const info = (await harness.execute(`PRAGMA index_info("${name}")`)).rows.map((c) => c[2])
      indexes.push(`${name}:unique=${r[2]}:(${info.join(',')})`)
    }
    shape.push(`${table}{${cols.join('|')}}{idx:${indexes.join(',')}}`)
    const row = (await harness.execute(`SELECT COUNT(*) FROM "${table}"`)).rows[0]
    counts.push(`${table}=${row ? Number(row[0]) : 0}`)
  }
  return { objects, shape: shape.sort(), counts: counts.sort() }
}

/** Seed rows in the shapes that exist BEFORE 0036 / 0037 run. */
async function seed(harness: RealD1Harness): Promise<void> {
  await harness.db.exec(
    `INSERT INTO "r2_gc_outbox" ("id","tenant_id","object_key","status","attempts","next_attempt_at","created_at") VALUES
       ('gc-1','tenant-a','a/keep.txt','pending',0,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
       ('gc-2','tenant-a','a/later.txt','pending',1,'2026-01-02T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
       ('gc-3','tenant-b','b/keep.txt','done',3,NULL,'2026-01-01T00:00:00.000Z');`
  )
  await harness.db.exec(
    `INSERT INTO "dead_deliveries" ("id","queue","payload","error","attempts","created_at") VALUES
       ('dd-1','webhooks','{"tenantId":"tenant-a","eventId":"e1"}','boom',3,1700000000000),
       ('dd-2','webhooks','{"tenantId":"tenant-b","eventId":"e2"}',NULL,1,1700000001000),
       ('dd-3','webhooks','{"eventId":"e3"}','no tenant',2,1700000002000);`
  )
}

async function buildUninterrupted(): Promise<{ harness: RealD1Harness; fp: Record<string, unknown> }> {
  const harness = await openEmpty()
  const first = rebuildStart()
  await execFiles(harness, FILES.slice(0, first))
  await seed(harness)
  await execFiles(harness, FILES.slice(first))
  const fp = await fingerprint(harness)
  return { harness, fp }
}

describe('migration re-entrancy (mid-file abort then full re-apply)', () => {
  for (const file of REBUILD_FILES) {
    it(`${file} converges when the run is interrupted after any statement`, async () => {
      const reference = await buildUninterrupted()
      const statements = splitStatements(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
      expect(statements.length, `${file}: expected a multi-statement rebuild`).toBeGreaterThan(2)

      const idx = FILES.indexOf(file)
      expect(idx, `${file} not discovered in ${MIGRATIONS_DIR}`).toBeGreaterThan(-1)

      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
      const recovery = recoveryStatements(sql)
      const dropIdx = statements.findIndex((s) => /^DROP TABLE/i.test(s))
      expect(dropIdx, `${file}: expected a DROP TABLE rebuild step`).toBeGreaterThan(-1)

      // cut = number of statements that ran before the run was abandoned.
      const needsIntervention: number[] = []
      for (let cut = 0; cut < statements.length; cut++) {
        const harness = await openEmpty()
        try {
          await execFiles(harness, FILES.slice(0, idx))
          await seed(harness)
          for (const statement of statements.slice(0, cut)) await harness.db.exec(statement)
          // Resume exactly the way filename-based tracking does: the file was never
          // recorded, so wrangler re-applies ALL of it.
          let aborted: string | null = null
          try {
            await execFile(harness, file)
          } catch (err) {
            aborted = err instanceof Error ? err.message : String(err)
          }
          if (aborted !== null) {
            // Plain re-apply could not repair this cut. It is only acceptable for the
            // DROP-then-RENAME window, and the header's recovery must close it.
            needsIntervention.push(cut)
            for (const statement of recovery) await harness.db.exec(statement)
          }
          await execFiles(harness, FILES.slice(idx + 1))
          const fp = await fingerprint(harness)
          expect(
            fp,
            `${file}: interrupted after statement ${cut + 1}/${statements.length}` +
              `${aborted === null ? '' : ' (recovered)'}`
          ).toEqual(reference.fp)
        } finally {
          harness.close()
        }
      }
      // The contract, stated as a set: every cut point self-heals except the one where
      // the live table name is momentarily absent. More than that means the ordering is
      // wrong; zero would mean the file claims a property it does not need to document.
      expect(
        needsIntervention,
        `${file}: cuts that a plain re-apply cannot repair must be exactly the ` +
          `DROP->RENAME window (statement ${dropIdx + 1})`
      ).toEqual([dropIdx + 1])
      expect(recovery.length, `${file}: that window needs documented recovery SQL`).toBeGreaterThan(0)
      reference.harness.close()
    })
  }

  it('re-applying the rebuild migrations twice preserves sqlite_master and row counts', async () => {
    const harness = await openEmpty()
    try {
      const first = rebuildStart()
      await execFiles(harness, FILES.slice(0, first))
      await seed(harness)
      await execFiles(harness, FILES.slice(first))
      const afterFirst = await fingerprint(harness)

      // Second pass over the already-migrated database. Scoped deliberately to the
      // hand-written rebuild files: the Drizzle-generated ones use bare
      // CREATE TABLE / ALTER TABLE ADD COLUMN and are guaranteed re-entrancy only by
      // filename tracking never re-running a recorded file.
      for (const file of REBUILD_FILES) await execFile(harness, file)
      const afterSecond = await fingerprint(harness)
      expect(afterSecond, 'schema or row counts changed after re-applying 0036/0037').toEqual(
        afterFirst
      )
    } finally {
      harness.close()
    }
  })

  for (const file of REBUILD_FILES) {
    it(`${file} documents a recovery that repairs the one cut point SQL cannot make resumable`, async () => {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
      const recovery = recoveryStatements(sql)
      expect(
        recovery.length,
        `${file}: header must state the exact manual recovery SQL for the post-DROP cut point`
      ).toBeGreaterThan(0)

      const statements = splitStatements(sql)
      const dropIdx = statements.findIndex((s) => /^DROP TABLE/i.test(s))
      expect(dropIdx, `${file}: expected a DROP TABLE rebuild step`).toBeGreaterThan(-1)

      const reference = await buildUninterrupted()
      const idx = FILES.indexOf(file)
      const harness = await openEmpty()
      try {
        await execFiles(harness, FILES.slice(0, idx))
        await seed(harness)
        // Abort immediately after the old table is gone: rows are stranded in <name>_new.
        for (const statement of statements.slice(0, dropIdx + 1)) await harness.db.exec(statement)
        const rebuilt = /DROP TABLE (?:IF EXISTS )?"([^"]+)"/i.exec(statements[dropIdx] ?? '')
        expect(rebuilt, `${file}: unreadable DROP TABLE target`).not.toBeNull()
        const stranded = await harness.execute(`SELECT COUNT(*) FROM "${strandedTable(rebuilt)}"`)
        expect(scalar(stranded), `${file}: rows must still be recoverable`).toBe(3)

        for (const statement of recovery) await harness.db.exec(statement)
        await execFiles(harness, FILES.slice(idx + 1))
        expect(
          await fingerprint(harness),
          `${file}: documented recovery must reach the uninterrupted end state`
        ).toEqual(reference.fp)
      } finally {
        harness.close()
        reference.harness.close()
      }
    })
  }

  it('tenant-scoped uniqueness still holds after a rebuild re-apply', async () => {
    const harness = await createRealD1({ migrationsDir: MIGRATIONS_DIR })
    try {
      // createRealD1 already applied the set once; re-apply the rebuild files on top.
      for (const file of REBUILD_FILES) await execFile(harness, file)
      await harness.db.exec(
        `INSERT INTO "r2_gc_outbox" ("id","tenant_id","object_key","status","attempts","created_at")
         VALUES ('gc-10','tenant-a','shared/key.txt','pending',0,'2026-01-01T00:00:00.000Z')`
      )
      await harness.db.exec(
        `INSERT OR IGNORE INTO "r2_gc_outbox" ("id","tenant_id","object_key","status","attempts","created_at")
         VALUES ('gc-11','tenant-b','shared/key.txt','pending',0,'2026-01-01T00:00:00.000Z')`
      )
      const other = await harness.execute(
        `SELECT COUNT(*) FROM "r2_gc_outbox" WHERE "object_key" = 'shared/key.txt' AND "tenant_id" = 'tenant-b'`
      )
      expect(scalar(other), 'second tenant must keep its own GC row').toBe(1)

      // Same key, same tenant, different id -> must be refused by the named unique index.
      const rejected = await harness
        .execute(
          `INSERT INTO "r2_gc_outbox" ("id","tenant_id","object_key","status","attempts","created_at")
           VALUES ('gc-12','tenant-b','shared/key.txt','pending',0,'2026-01-01T00:00:00.000Z')`
        )
        .then(() => false)
        .catch(() => true)
      expect(rejected, 'expected a UNIQUE violation on (tenant_id, object_key)').toBe(true)
    } finally {
      harness.close()
    }
  })
})
