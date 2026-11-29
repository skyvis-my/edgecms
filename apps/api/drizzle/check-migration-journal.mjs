#!/usr/bin/env node
/**
 * Migration journal consistency guard (wave 20261129, item 1).
 *
 * WHY: drizzle/migrations contains hand-numbered SQL files (0026..0031+)
 * that were applied via `wrangler d1 migrations apply` (filename order) but
 * never registered in meta/_journal.json, and no snapshots exist past 0025.
 * Running `drizzle-kit generate` in that state would emit idx 26 (colliding
 * with 0026_perf_index_fixes.sql) diffed against the stale 0025 snapshot,
 * re-emitting already-applied DDL.
 *
 * This guard FAILS CLOSED: it must run before `drizzle-kit generate`
 * (wire it into the db:generate script) and exits non-zero whenever the
 * journal does not faithfully describe the SQL files on disk:
 *   - duplicate numeric prefixes among SQL files (e.g. two 0006_* files)
 *   - duplicate or out-of-order idx values in the journal
 *   - a journal entry whose tag has no matching <tag>.sql file
 *   - an SQL file with no matching journal entry (hand-numbered drift)
 *
 * Reconciliation requires regenerating a fresh snapshot for the current
 * schema (follow-up ticket); until then db:generate is intentionally blocked.
 *
 * Usage: node drizzle/check-migration-journal.mjs [migrationsDir]
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * @param {string} migrationsDir directory containing *.sql and meta/_journal.json
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function checkMigrationJournal(migrationsDir) {
  const errors = []

  let files
  let journalRaw
  try {
    files = readdirSync(migrationsDir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort()
  } catch (err) {
    return { ok: false, errors: [`cannot read migrations dir: ${err.message}`] }
  }
  try {
    journalRaw = readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8')
  } catch (err) {
    return { ok: false, errors: [`cannot read meta/_journal.json: ${err.message}`] }
  }

  let journal
  try {
    journal = JSON.parse(journalRaw)
  } catch (err) {
    return { ok: false, errors: [`meta/_journal.json is not valid JSON: ${err.message}`] }
  }
  const entries = Array.isArray(journal.entries) ? journal.entries : []

  // Duplicate numeric prefixes among SQL files (wrangler applies both, but
  // drizzle-kit cannot represent them and generate would collide).
  const seenPrefix = new Map()
  for (const f of files) {
    const prefix = f.slice(0, 4)
    if (seenPrefix.has(prefix)) {
      errors.push(`duplicate migration prefix ${prefix}: ${seenPrefix.get(prefix)} and ${f}`)
    } else {
      seenPrefix.set(prefix, f)
    }
  }

  // Journal internal consistency.
  const seenIdx = new Set()
  let prevIdx = -1
  for (const e of entries) {
    if (typeof e.idx !== 'number' || !Number.isInteger(e.idx)) {
      errors.push(`journal entry has non-integer idx: ${JSON.stringify(e)}`)
      continue
    }
    if (seenIdx.has(e.idx)) errors.push(`duplicate journal idx ${e.idx}`)
    seenIdx.add(e.idx)
    if (e.idx <= prevIdx) errors.push(`journal idx out of order: ${e.idx} after ${prevIdx}`)
    prevIdx = e.idx
    if (!files.includes(`${e.tag}.sql`)) {
      errors.push(`journal entry ${e.idx} (${e.tag}) has no matching SQL file`)
    }
  }

  // Every SQL file must be registered in the journal by exact tag.
  const tags = new Set(entries.map((e) => e.tag))
  for (const f of files) {
    const tag = f.replace(/\.sql$/, '')
    if (!tags.has(tag)) {
      errors.push(`SQL file ${f} is not registered in meta/_journal.json (hand-numbered drift)`)
    }
  }

  return { ok: errors.length === 0, errors }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const dir =
    process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), 'migrations')
  const { ok, errors } = checkMigrationJournal(dir)
  if (!ok) {
    console.error('[check-migration-journal] FAILED — db:generate is blocked:')
    for (const e of errors) console.error(`  - ${e}`)
    console.error(
      'Reconcile the journal AND regenerate a current snapshot before running drizzle-kit generate.'
    )
    process.exit(1)
  }
  console.log('[check-migration-journal] OK — journal matches SQL files.')
}