#!/usr/bin/env node
/**
 * Migration journal consistency guard (wave 20261129, item 1; re-baselined in
 * the round-2 CI/release hardening pass).
 *
 * WHY: drizzle/migrations is a hand-numbered, filename-ordered migration set.
 * `cf/wrangler d1 migrations apply` and the test harness
 * (test-utils/real-d1.ts) both apply in FILENAME order, and the real
 * production `d1_migrations` table records applied migrations by FILENAME —
 * it never reads this journal. meta/_journal.json is consumed only by
 * `drizzle-kit generate` (next idx) and by snapshot bookkeeping.
 *
 * The journal had drifted to ONE entry (0025) while dozens of .sql files
 * existed, so any db:generate would emit colliding idx and re-apply
 * already-applied DDL; the guard is FAIL-CLOSED and blocked that path (and
 * every migration-requiring hotfix) at zero registration. The journal has now
 * been RE-BASELINED (scripts/rebase-migration-journal.ts) to describe every
 * file on disk in filename order (tags = exact filenames; the 0006_* files and
 * the 0033_* batch registered under distinct idx). That mapping is safe
 * against production: it mirrors what production has already applied, it does
 * not rename or reorder files, and it cannot change what
 * `d1 migrations apply` considers pending.
 *
 * DOCUMENTED, UNRESOLVED (owner-gated):
 *  1. duplicate numeric prefix 0006 — 0006_blue_manta.sql AND
 *     0006_stormy_warbird.sql are both recorded by name in the real
 *     production/staging `d1_migrations` tables. Renaming or merging either
 *     file would make the deploy path treat it as a new pending migration and
 *     re-run it (data-loss risk), so the duplicate is documented, not
 *     resolved. Until an owner decides otherwise this error intentionally
 *     keeps `drizzle-kit generate` blocked for it.
 *  2. SNAPSHOT RECONCILIATION — snapshots exist only through 0025
 *     (0025_snapshot.json). Everything after it has no snapshot, so
 *     `drizzle-kit generate` would diff the schema against stale 0025 state
 *     and re-emit already-applied DDL. Regenerating the snapshot chain
 *     requires the true production/staging D1 schema state — OWNER-GATED, not
 *     guessed here.
 *
 * EMERGENCY HOTFIX PATH (schema change without db:generate):
 *   1. hand-write `drizzle/migrations/00NN_<name>.sql` with a numeric prefix
 *      higher than every existing file (see `ls drizzle/migrations | tail`),
 *   2. append the matching journal entry { idx: entries.length, version: "6",
 *      when: <ms>, tag: "<NNNN>_<name>", breakpoints: true } so tag order
 *      still equals filename sort order (scripts/migration-journal-parity.test.ts
 *      and check:tests fail otherwise),
 *   3. let the deploy workflows apply it by filename (they gate on
 *      scripts/classify-migrations.ts, not on this guard).
 *
 * Usage: node drizzle/check-migration-journal.mjs [migrationsDir]
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * @param {string} migrationsDir directory containing *.sql and meta/_journal.json
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
export function checkMigrationJournal(migrationsDir) {
  const errors = []
  const warnings = []

  let files
  let journalRaw
  try {
    files = readdirSync(migrationsDir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort()
  } catch (err) {
    return { ok: false, errors: [`cannot read migrations dir: ${err.message}`], warnings }
  }
  try {
    journalRaw = readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8')
  } catch (err) {
    return { ok: false, errors: [`cannot read meta/_journal.json: ${err.message}`], warnings }
  }

  let journal
  try {
    journal = JSON.parse(journalRaw)
  } catch (err) {
    return { ok: false, errors: [`meta/_journal.json is not valid JSON: ${err.message}`], warnings }
  }
  const entries = Array.isArray(journal.entries) ? journal.entries : []

  // Duplicate numeric prefixes among SQL files (wrangler applies both, but
  // drizzle-kit cannot represent them and generate would collide). Kept a
  // hard error: see DOCUMENTED, UNRESOLVED item 1 in this file header.
  const seenPrefix = new Map()
  for (const f of files) {
    const prefix = f.slice(0, 4)
    if (seenPrefix.has(prefix)) {
      errors.push(
        `duplicate migration prefix ${prefix}: ${seenPrefix.get(prefix)} and ${f} ` +
          `(intentional duplicate applied by name in production d1_migrations — see ` +
          `check-migration-journal.mjs header item 1; do NOT rename either file)`
      )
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

  // Parity: journal tag order MUST equal the on-disk filename sort order,
  // because that is the order the harness (real-d1.ts) and production
  // (`d1 migrations apply`) actually run migrations in. Set membership alone
  // would let the journal promise a different order than what executes.
  const journalTagOrder = entries.map((e) => e.tag)
  const diskFileOrder = files.map((f) => f.replace(/\.sql$/, ''))
  if (journalTagOrder.length === diskFileOrder.length) {
    for (let i = 0; i < diskFileOrder.length; i += 1) {
      if (journalTagOrder[i] !== diskFileOrder[i]) {
        errors.push(
          `journal tag order diverges from filename order at position ${i}: ` +
            `journal=${journalTagOrder[i]} disk=${diskFileOrder[i]}`
        )
        break
      }
    }
  }

  // Snapshot bookkeeping. drizzle-kit names snapshots
  // `<tag-prefix>_snapshot.json`. If snapshots exist at all but none covers
  // the LAST journal entry, generate would diff against a stale snapshot and
  // re-emit already-applied DDL (see header item 2). A migration set with NO
  // snapshots is treated as greenfield/hand-written and is not blocked here.
  let snapshotFiles = []
  try {
    snapshotFiles = readdirSync(join(migrationsDir, 'meta')).filter((f) => f.endsWith('_snapshot.json'))
  } catch {
    /* meta directory read failures already surfaced above */
  }
  if (entries.length > 0 && snapshotFiles.length > 0) {
    const covered = new Set(snapshotFiles.map((f) => f.replace(/_snapshot\.json$/, '')))
    const lastPrefix = String(entries[entries.length - 1].tag ?? '').split('_')[0]
    if (!covered.has(lastPrefix)) {
      // Only the gap AFTER the newest covered snapshot matters for generate:
      // drizzle-kit diffs against the last snapshot by filename order, so the
      // actionable drift is entries newer than `max(covered)`.
      const maxCovered = [...covered].sort().at(-1) ?? ''
      const gap = [
        ...new Set(
          entries
            .map((e) => String(e.tag ?? '').split('_')[0])
            .filter((prefix) => prefix && prefix > maxCovered && !covered.has(prefix))
        ),
      ]
      const exampleTags = entries
        .filter((e) => gap.includes(String(e.tag ?? '').split('_')[0]))
        .slice(0, 3)
        .map((e) => e.tag)
      errors.push(
        `SNAPSHOT RECONCILIATION OUTSTANDING (owner-gated, header item 2): newest snapshot covers ` +
          `prefix ${maxCovered}, but journal entries after it have no snapshot: ${gap.join(', ')} — ` +
          `e.g. ${exampleTags.join(', ')}. ` +
          `drizzle-kit generate would diff against a stale snapshot and re-emit already-applied DDL. ` +
          `Reconcile by regenerating a snapshot for the CURRENT production/staging D1 schema state ` +
          `(owner action — requires the live DB); ship schema hotfixes via the EMERGENCY HOTFIX PATH ` +
          `in this file header instead of db:generate.`
      )
    }
  }

  return { ok: errors.length === 0, errors, warnings }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const dir =
    process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), 'migrations')
  const { ok, errors, warnings } = checkMigrationJournal(dir)
  for (const w of warnings) console.warn(`[check-migration-journal] WARN: ${w}`)
  if (!ok) {
    console.error('[check-migration-journal] FAILED — db:generate is blocked:')
    for (const e of errors) console.error(`  - ${e}`)
    console.error(
      'Journal drift is fatal; a snapshot gap (if listed) needs owner-gated reconciliation with the ' +
        'live D1 state. See the header of this file for the hotfix path.'
    )
    process.exit(1)
  }
  console.log('[check-migration-journal] OK — journal matches SQL files (set + order).')
}
