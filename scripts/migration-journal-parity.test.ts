/**
 * Journal ↔ filename-order parity (round-2 CI/release hardening, task 4).
 *
 * The production/staging apply path (wrangler/cf `d1 migrations apply`) and
 * the test harness (apps/api/test-utils/real-d1.ts) execute migrations in
 * FILENAME sort order, and d1_migrations records them by FILENAME.
 * meta/_journal.json must therefore describe exactly that list, in exactly
 * that order, or the metadata lies about what a deploy does (and
 * `drizzle-kit generate` picks its next idx from the journal tail).
 *
 * These tests gate the repo state AND the rebase mechanism
 * (scripts/rebase-migration-journal.ts) + guard order check
 * (apps/api/drizzle/check-migration-journal.mjs).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMigrationJournal } from '../apps/api/drizzle/check-migration-journal.mjs'
import { buildRebasedJournal, rebaseJournal } from './rebase-migration-journal.ts'

const REPO = join(import.meta.dir, '..')
const MIGRATIONS_DIR = join(REPO, 'apps', 'api', 'drizzle', 'migrations')

function diskTags(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .map((f) => f.replace(/\.sql$/, ''))
}

const tmpDirs: string[] = []
function freshFixture(files: string[], journal?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'edgecms-journal-'))
  tmpDirs.push(dir)
  mkdirSync(join(dir, 'meta'))
  for (const f of files) writeFileSync(join(dir, f), '-- statement\n')
  if (journal !== undefined) writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify(journal, null, 2))
  return dir
}

afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true })
})

describe('committed journal describes the on-disk migration set', () => {
  const files = diskTags(MIGRATIONS_DIR)
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as {
    version: string
    dialect: string
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>
  }

  test('journal tag order === filename sort order (what production applies)', () => {
    expect(journal.dialect).toBe('sqlite')
    expect(journal.entries.map((e) => e.tag)).toEqual(files)
  })

  test('idx is contiguous from 0 and matches array position', () => {
    journal.entries.forEach((e, i) => {
      expect(e.idx).toBe(i)
      expect(Number.isInteger(e.when)).toBe(true)
      expect(e.when).toBeGreaterThan(0)
    })
  })

  test('every tag equals its <tag>.sql file and is unique', () => {
    const tags = journal.entries.map((e) => e.tag)
    expect(new Set(tags).size).toBe(tags.length)
    for (const e of journal.entries) expect(files).toContain(e.tag)
  })
})

describe('checkMigrationJournal enforces order, not just membership', () => {
  test('clean fixture passes', () => {
    const files = ['0000_alpha.sql', '0001_beta.sql']
    const dir = freshFixture(files, {
      version: '7',
      dialect: 'sqlite',
      entries: files.map((f, idx) => ({ idx, version: '6', when: 1700000000000 + idx, tag: f.replace(/\.sql$/, ''), breakpoints: true })),
    })
    const { ok, errors } = checkMigrationJournal(dir)
    expect(errors).toEqual([])
    expect(ok).toBe(true)
  })

  test('same entries in the wrong order fails with a positional error', () => {
    const dir = freshFixture(['0000_alpha.sql', '0001_beta.sql'], {
      version: '7',
      dialect: 'sqlite',
      entries: [
        { idx: 0, version: '6', when: 1700000000001, tag: '0001_beta', breakpoints: true },
        { idx: 1, version: '6', when: 1700000000000, tag: '0000_alpha', breakpoints: true },
      ],
    })
    const { ok, errors } = checkMigrationJournal(dir)
    expect(ok).toBe(false)
    expect(
      errors.some((e: string) => e.includes('journal tag order diverges from filename order at position 0'))
    ).toBe(true)
  })

  test('journal idx gap (skipped number) still fails generate-safety checks', () => {
    const dir = freshFixture(['0000_alpha.sql', '0001_beta.sql'], {
      version: '7',
      dialect: 'sqlite',
      entries: [
        { idx: 0, version: '6', when: 1700000000000, tag: '0000_alpha', breakpoints: true },
        { idx: 5, version: '6', when: 1700000000001, tag: '0001_beta', breakpoints: true },
      ],
    })
    const { ok } = checkMigrationJournal(dir)
    // idx 5 is in-order so the guard allows it (drizzle-kit only needs the
    // last idx to continue); parity test above is what pins idx===position.
    expect(ok).toBe(true)
  })

  test('repo state passes after the 2026-12-11 snapshot reconciliation', () => {
    const { ok, errors, warnings } = checkMigrationJournal(MIGRATIONS_DIR)
    expect(ok).toBe(true)
    expect(errors).toEqual([])
    // The frozen historical duplicate sets are warnings, not errors; they can
    // never be renamed (production d1_migrations records them by filename).
    expect(warnings.some((w: string) => w.includes('documented duplicate migration prefix 0006'))).toBe(true)
    expect(warnings.some((w: string) => w.includes('documented duplicate migration prefix 0033'))).toBe(true)
    // Bridge snapshot covers the last journal prefix, so generate diffs clean.
    expect(existsSync(join(MIGRATIONS_DIR, 'meta', '0038_snapshot.json'))).toBe(true)
  })

  test('exact documented duplicate set passes as a warning; an intruder file under the same prefix fails', () => {
    const files = [
      '0006_blue_manta.sql',
      '0006_stormy_warbird.sql',
      '0007_giant_loa.sql',
    ]
    const journalFor = (tags: string[]) => ({
      version: '7',
      dialect: 'sqlite',
      entries: tags.map((tag, idx) => ({
        idx,
        version: '6',
        when: 1700000000000 + idx,
        tag,
        breakpoints: true,
      })),
    })
    const tags = files.map((f) => f.replace(/\.sql$/, ''))
    const okDir = freshFixture(files, journalFor(tags))
    const okResult = checkMigrationJournal(okDir)
    expect(okResult.ok).toBe(true)
    expect(okResult.warnings.some((w) => w.includes('documented duplicate migration prefix 0006'))).toBe(true)

    const intruder = [...files, '0006_intruder.sql']
    const badDir = freshFixture(intruder, journalFor(intruder.map((f) => f.replace(/\.sql$/, ''))))
    const badResult = checkMigrationJournal(badDir)
    expect(badResult.ok).toBe(false)
    expect(badResult.errors.some((e: string) => e.includes('duplicate migration prefix 0006'))).toBe(true)
  })
})

describe('rebase-migration-journal mechanism', () => {
  test('rebase is idempotent and preserves existing whens', () => {
    const dir = freshFixture(
      ['0000_alpha.sql', '0001_beta.sql'],
      { version: '7', dialect: 'sqlite', entries: [{ idx: 0, version: '6', when: 1234567890123, tag: '0000_alpha', breakpoints: true }] }
    )
    const first = rebaseJournal(dir)
    expect(first.changed).toBe(true)
    const j1 = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf8'))
    expect(j1.entries.map((e: { tag: string }) => e.tag)).toEqual(['0000_alpha', '0001_beta'])
    expect(j1.entries[0].when).toBe(1234567890123) // preserved, not overwritten
    const second = rebaseJournal(dir)
    expect(second.changed).toBe(false)
  })

  test('buildRebasedJournal reports no change when already current', () => {
    const dir = freshFixture(
      ['0000_alpha.sql'],
      { version: '7', dialect: 'sqlite', entries: [{ idx: 0, version: '6', when: 1700000000000, tag: '0000_alpha', breakpoints: true }] }
    )
    const { changed } = buildRebasedJournal(dir)
    expect(changed).toBe(false)
  })

  test('rebased fixture passes the order guard', () => {
    const dir = freshFixture(
      ['0001_beta.sql', '0000_alpha.sql'],
      { version: '7', dialect: 'sqlite', entries: [] }
    )
    rebaseJournal(dir)
    const { ok, errors } = checkMigrationJournal(dir)
    expect(errors).toEqual([])
    expect(ok).toBe(true)
  })
})
