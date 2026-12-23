/**
 * PE-290 (MAIN parity): journal ↔ filename-order parity for this fork.
 * Production applies migrations in filename sort order and d1_migrations
 * records them by filename, so meta/_journal.json must describe exactly
 * that list in exactly that order (and check-migration-journal must
 * enforce order, not just membership) — otherwise drift stays green.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkMigrationJournal } from '../apps/api/drizzle/check-migration-journal.mjs'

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

  test('committed journal passes the generate guard', () => {
    const result = checkMigrationJournal(MIGRATIONS_DIR) as { ok: boolean }
    expect(result.ok).toBe(true)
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
    const result = checkMigrationJournal(dir) as { ok: boolean }
    expect(result.ok).toBe(true)
  })

  test('out-of-order journal fails', () => {
    const files = ['0000_alpha.sql', '0001_beta.sql']
    const dir = freshFixture(files, {
      version: '7',
      dialect: 'sqlite',
      entries: [...files].reverse().map((f, idx) => ({ idx, version: '6', when: 1700000000000 + idx, tag: f.replace(/\.sql$/, ''), breakpoints: true })),
    })
    const result = checkMigrationJournal(dir) as { ok: boolean }
    expect(result.ok).toBe(false)
  })
})
