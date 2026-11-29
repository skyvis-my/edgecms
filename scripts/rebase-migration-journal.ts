/**
 * Re-baseline apps/api/drizzle/migrations/meta/_journal.json from the .sql
 * files actually on disk (filename sort order = the order the harness and
 * `d1 migrations apply` execute in).
 *
 * WHY: the journal drifted to a single entry while 36+ hand-numbered files
 * existed, which fails the fail-closed journal guard
 * (apps/api/drizzle/check-migration-journal.mjs) and makes every
 * migration-requiring workflow fight stale metadata. This script regenerates
 * entries {idx, version, when, tag, breakpoints} in disk order, preserving the
 * `when` of entries already present so re-running it is stable and
 * idempotent. It NEVER renames, deletes, or rewrites .sql files: production
 * `d1_migrations` tracks applied migrations by filename, so renaming a file
 * would make it re-apply (data loss). New untracked-but-committed files must
 * be re-registered here before `bun run check:tests` / db:generate.
 *
 * drizzle-kit compatibility notes:
 *   - idx is renumbered to the array position (strictly ascending), which is
 *     what `drizzle-kit generate` reads to pick the NEXT idx (`last.idx + 1`).
 *   - snapshot files are keyed by TAG PREFIX (`<tag.split('_')[0]>.json` in
 *     drizzle-kit's writer), so renumbering idx does not orphan existing
 *     snapshots; generate reads the newest snapshot by filename.
 *   - `breakpoints: true` and entry `version: "6"` match the format
 *     drizzle-kit 0.31.x writes.
 *
 * Usage: bun scripts/rebase-migration-journal.ts [--dir <migrationsDir>] [--dry-run]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type JournalEntry = {
  idx: number
  version: string
  when: number
  tag: string
  breakpoints: boolean
}

export type Journal = { version: string; dialect: string; entries: JournalEntry[] }

export function listMigrationTags(migrationsDir: string): string[] {
  return readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .map((f) => f.replace(/\.sql$/, ''))
}

/** Best-effort original commit time; falls back to file mtime, then sequence. */
function whenForTag(migrationsDir: string, tag: string, fallbackBase: number): number {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct', '--', `${tag}.sql`], {
      cwd: migrationsDir,
      encoding: 'utf8',
    }).trim()
    if (out) return Number(out) * 1000
  } catch {
    /* not a git checkout (tarball/CI cache) — fall through */
  }
  const file = join(migrationsDir, `${tag}.sql`)
  if (existsSync(file)) return Math.floor(statSync(file).mtimeMs)
  return fallbackBase
}

export function buildRebasedJournal(migrationsDir: string): { journal: Journal; changed: boolean } {
  const journalPath = join(migrationsDir, 'meta', '_journal.json')
  const previous: Journal = existsSync(journalPath)
    ? (JSON.parse(readFileSync(journalPath, 'utf8')) as Journal)
    : { version: '7', dialect: 'sqlite', entries: [] }
  const previousByTag = new Map(previous.entries.map((e) => [e.tag, e]))
  const tags = listMigrationTags(migrationsDir)

  const entries: JournalEntry[] = tags.map((tag, idx) => ({
    idx,
    version: previousByTag.get(tag)?.version ?? '6',
    when:
      previousByTag.get(tag)?.when ??
      whenForTag(migrationsDir, tag, (previous.entries.at(-1)?.when ?? Date.now()) + idx * 1000 + 1000),
    tag,
    breakpoints: previousByTag.get(tag)?.breakpoints ?? true,
  }))

  const journal: Journal = { version: previous.version ?? '7', dialect: previous.dialect ?? 'sqlite', entries }
  const changed = JSON.stringify(journal) !== JSON.stringify(previous)
  return { journal, changed }
}

export function rebaseJournal(migrationsDir: string, dryRun = false): { entries: number; changed: boolean } {
  const { journal, changed } = buildRebasedJournal(migrationsDir)
  if (!dryRun && changed) {
    writeFileSync(join(migrationsDir, 'meta', '_journal.json'), JSON.stringify(journal, null, 2) + '\n')
  }
  return { entries: journal.entries.length, changed }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const dirIdx = args.indexOf('--dir')
  const dir =
    dirIdx !== -1 && args[dirIdx + 1]
      ? args[dirIdx + 1]
      : join(import.meta.dir, '..', 'apps', 'api', 'drizzle', 'migrations')
  const dryRun = args.includes('--dry-run')
  const { entries, changed } = rebaseJournal(dir, dryRun)
  console.log(
    `${dryRun ? '[dry-run] would write' : changed ? 'wrote' : 'unchanged'} journal: ` +
      `${entries} entries for ${dir}`
  )
}
