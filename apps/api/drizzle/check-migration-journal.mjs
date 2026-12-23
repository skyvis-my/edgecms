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
 * RESOLVED DECISIONS (2026-12-11 snapshot reconciliation):
 *  1. Duplicate numeric prefixes are FROZEN, exact-set allowlisted:
 *     0006 (0006_blue_manta.sql + 0006_stormy_warbird.sql) and the 0033 batch
 *     (0033_01/02/03 + 0033_tenant_columns_backfill.sql). Every file is
 *     recorded by name in production/staging `d1_migrations`; renaming or
 *     merging any of them would make the deploy path treat it as a new
 *     pending migration and re-run it (data-loss risk). The exact allowlisted
 *     sets pass as WARNINGS; any other duplicate prefix remains a hard error.
 *     Never add a new file to an allowlisted prefix set.
 *  2. SNAPSHOT RECONCILIATION — `0038_snapshot.json` is installed as a bridge
 *     snapshot (prevId chained to 0025_snapshot.json) describing the current
 *     TS schema state. It was derived with drizzle-kit from
 *     `src/database/schema/index.ts` — the exact state `generate` diffs
 *     against — and cross-checked against (a) a local DB built by applying
 *     all 43 migrations in filename order and (b) read-only live
 *     staging/production schema dumps. Known residuals, deliberately NOT
 *     encoded in the snapshot: legacy column defaults the TS schema dropped
 *     in the fail-closed pass, two DB-only indexes, and live-only auth
 *     objects (e.g. `session.mfaVerified`, `user.twoFactorEnabled`) that
 *     exist in no MAIN migration or schema file. Live staging/production
 *     `d1_migrations` currently record through 0031 only; 0032–0038 apply by
 *     filename on next deploy, independent of this snapshot. Intermediate
 *     per-prefix snapshots (0026–0037) remain absent by design: drizzle-kit
 *     reads only the newest snapshot.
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

  // Duplicate numeric prefixes among SQL files (wrangler applies every file
  // by name, but drizzle-kit keyed snapshots by prefix cannot represent a
  // new duplicate). The two historical sets in header item 1 are frozen and
  // pass as warnings; any other duplicate stays a hard error.
  // Fork allowlist (R38 port of the MAIN guard): only the frozen exact
  // sets that exist in this repo pass as warnings; journal reconciliation
  // (truncated at idx 25) remains owner-gated — the guard fails closed on
  // unregistered files until then, by design.
  const DOCUMENTED_DUPLICATE_PREFIXES = new Map([
    ['0006', ['0006_blue_manta.sql', '0006_stormy_warbird.sql']],
  ])
  const filesByPrefix = new Map()
  for (const f of files) {
    const prefix = f.slice(0, 4)
    if (!filesByPrefix.has(prefix)) filesByPrefix.set(prefix, [])
    filesByPrefix.get(prefix).push(f)
  }
  for (const [prefix, group] of filesByPrefix) {
    if (group.length < 2) continue
    const allowlisted = DOCUMENTED_DUPLICATE_PREFIXES.get(prefix)
    if (allowlisted && allowlisted.length === group.length && allowlisted.every((f) => group.includes(f))) {
      warnings.push(
        `documented duplicate migration prefix ${prefix}: ${group.join(', ')} ` +
          `(frozen exact set applied by filename in production d1_migrations — see ` +
          `check-migration-journal.mjs header item 1; do NOT rename any of these files)`
      )
      continue
    }
    for (const f of group.slice(1)) {
      errors.push(
        `duplicate migration prefix ${prefix}: ${group[0]} and ${f} ` +
          `(not a documented frozen duplicate set — see check-migration-journal.mjs ` +
          `header item 1; do NOT reuse a numeric prefix for a new migration)`
      )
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
        `SNAPSHOT RECONCILIATION OUTSTANDING (header item 2): newest snapshot covers ` +
          `prefix ${maxCovered}, but journal entries after it have no snapshot: ${gap.join(', ')} — ` +
          `e.g. ${exampleTags.join(', ')}. ` +
          `drizzle-kit generate would diff against a stale snapshot and re-emit already-applied DDL. ` +
          `Reconcile by installing a bridge snapshot for the CURRENT schema state (see header ` +
          `item 2 for how the 0038 bridge was derived and verified); ship schema hotfixes via the ` +
          `EMERGENCY HOTFIX PATH in this file header instead of db:generate.`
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
      'Journal drift is fatal; a snapshot gap (if listed) needs a bridge snapshot for the ' +
        'current schema state. See the header of this file for the hotfix path.'
    )
    process.exit(1)
  }
  console.log('[check-migration-journal] OK — journal matches SQL files (set + order).')
}
