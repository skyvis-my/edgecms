import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  classifyMigrations,
  classifySql,
  normalizeSql,
  pendingNamesFromJson,
  runClassifyCli,
} from './classify-migrations'

const rules = (file: string, sql: string) =>
  classifySql(file, sql)
    .findings.filter((f) => f.destructive)
    .map((f) => f.rule)

describe('classify-migrations: SQLite identifier quoting (round-2 audit bypasses)', () => {
  // The exact payloads from the audit. These were classified ADDITIVE by the
  // old inline heredoc regex and auto-applied to production.
  it('flags backtick-quoted UPDATE ... SET without WHERE (0010-style quoting)', () => {
    const sql = 'UPDATE `assets` SET `createdBy` = NULL'
    expect(classifySql('x.sql', sql).status).toBe('destructive')
    expect(rules('x.sql', sql)).toContain('update-without-where')
  })

  it('flags backtick-quoted ALTER TABLE ... RENAME (drizzle-kit quoting style)', () => {
    const sql = 'ALTER TABLE `t` RENAME TO x'
    expect(rules('x.sql', sql)).toEqual(expect.arrayContaining(['alter-rename']))
  })

  it('flags bracket-quoted identifiers', () => {
    expect(rules('x.sql', 'UPDATE [assets] SET [owner] = 1')).toContain('update-without-where')
    expect(rules('x.sql', 'ALTER TABLE [t] DROP COLUMN [c]')).toContain('alter-drop')
    expect(rules('x.sql', 'DELETE FROM [entries]')).toContain('delete')
  })

  it('flags double-quoted identifiers (drizzle-kit "entries" style)', () => {
    expect(rules('x.sql', 'UPDATE "entries" SET "slug" = \'a\'')).toContain('update-without-where')
    expect(rules('x.sql', 'DROP TABLE "cache_tags"')).toContain('drop')
    expect(rules('x.sql', 'ALTER TABLE "entries" RENAME COLUMN "a" TO "b"')).toContain('alter-rename')
  })

  it('flags bare identifiers', () => {
    expect(rules('x.sql', 'UPDATE assets SET owner = 1')).toContain('update-without-where')
    expect(rules('x.sql', 'ALTER TABLE t RENAME TO x')).toContain('alter-rename')
  })

  it('does not let a quoted keyword masquerade as an identifier-safe statement', () => {
    // `drop` and `update` quoted as identifiers must NOT trigger rules…
    expect(rules('x.sql', 'ALTER TABLE `jobs` ADD COLUMN `update` text')).toEqual([])
    // …but the real statement underneath still gets classified.
    expect(rules('x.sql', 'DROP TABLE `logs`')).toContain('drop')
  })
})

describe('classify-migrations: destructive policy', () => {
  it('flags TRUNCATE', () => {
    expect(rules('x.sql', 'TRUNCATE assets')).toContain('truncate')
  })

  it('flags DELETE with and without WHERE', () => {
    expect(rules('x.sql', 'DELETE FROM assets')).toContain('delete')
    expect(rules('x.sql', 'DELETE FROM `assets` WHERE `kind` = \'tmp\'')).toContain('delete')
  })

  it('flags UPDATE without WHERE but reports UPDATE ... WHERE as non-destructive', () => {
    expect(rules('x.sql', 'UPDATE "entries" SET "status" = \'draft\'')).toContain('update-without-where')
    const guarded = classifySql('x.sql', 'UPDATE "entries" SET "tenant_id" = \'g\' WHERE "tenant_id" IS NULL')
    expect(guarded.status).toBe('additive')
    expect(guarded.findings.map((f) => f.rule)).toContain('update-with-where')
  })

  it('flags any leading DROP', () => {
    for (const sql of ['DROP TABLE a', 'DROP INDEX `i`', 'DROP VIEW [v]', 'DROP TRIGGER t']) {
      expect(rules('x.sql', sql)).toContain('drop')
    }
  })

  it('flags ALTER TABLE ... DROP (column/table constraint)', () => {
    expect(rules('x.sql', 'ALTER TABLE "assets" DROP COLUMN "legacy"')).toContain('alter-drop')
  })

  it('treats CREATE UNIQUE INDEX on an existing table as destructive', () => {
    const verdict = classifySql('x.sql', 'CREATE UNIQUE INDEX `u` ON `assets` (`slug`)')
    expect(verdict.status).toBe('destructive')
    expect(verdict.findings[0]?.rule).toBe('create-unique-index-existing-table')
    expect(verdict.findings[0]?.detail).toContain('assets')
  })

  it('allows CREATE UNIQUE INDEX on a table created in the same file', () => {
    const sql = [
      'CREATE TABLE `new_t` (`id` text, `slug` text);',
      'CREATE UNIQUE INDEX `new_t_slug_u` ON `new_t` (`slug`);',
    ].join('\n')
    expect(classifySql('x.sql', sql).status).toBe('additive')
  })

  it('does NOT flag a benign non-unique CREATE INDEX IF NOT EXISTS', () => {
    // Isolated case (audit finding 3): the classifier must not cry wolf on the
    // shape every performance migration emits, or the pipeline gets ignored.
    for (const sql of [
      'CREATE INDEX IF NOT EXISTS `idx_a` ON `assets` (`created_at`);',
      'CREATE INDEX IF NOT EXISTS idx_b ON entries (slug);',
      'CREATE INDEX IF NOT EXISTS [idx_c] ON [entries] ([slug]);',
      'CREATE INDEX IF NOT EXISTS "idx_d" ON "entries" ("slug");',
    ]) {
      const verdict = classifySql('benign.sql', sql)
      expect(verdict.status).toBe('additive')
      expect(verdict.findings).toEqual([])
    }
    // Contrast: the UNIQUE variant on a pre-existing table IS destructive.
    expect(classifySql('u.sql', 'CREATE UNIQUE INDEX IF NOT EXISTS `i` ON `entries` (`slug`)').status).toBe(
      'destructive'
    )
  })

  it('allows additive statements: CREATE TABLE, CREATE INDEX, ALTER ADD, INSERT', () => {
    const sql = [
      'CREATE TABLE IF NOT EXISTS `t` (`id` text PRIMARY KEY, `a` text REFERENCES `u`(`id`) ON DELETE CASCADE);',
      'CREATE INDEX IF NOT EXISTS `t_a_idx` ON `t` (`a`);',
      'ALTER TABLE `tenants` ADD `localeCatalog` text DEFAULT \'["en"]\' NOT NULL;',
      "INSERT INTO `t` (`id`) VALUES ('x');",
    ].join('\n')
    expect(classifySql('additive.sql', sql).status).toBe('additive')
  })

  it('does not flag FK ON DELETE/UPDATE clauses as destructive', () => {
    const sql =
      'CREATE TABLE `c` (`id` text, `p` text REFERENCES `p`(`id`) ON DELETE SET NULL ON UPDATE CASCADE);'
    expect(classifySql('fk.sql', sql).findings).toEqual([])
    expect(classifySql('fk2.sql', 'ALTER TABLE `c` ADD `p2` text REFERENCES `p`(`id`) ON DELETE CASCADE').findings).toEqual([])
  })

  it('flags DML inside trigger bodies', () => {
    const sql = [
      'CREATE TRIGGER trg AFTER DELETE ON entries BEGIN',
      '  DELETE FROM cache_tags WHERE tag = OLD.slug;',
      'END;',
    ].join('\n')
    expect(rules('trig.sql', sql)).toContain('delete')
  })
})

describe('classify-migrations: comment/string stripping (audit-confirmed premises)', () => {
  it('strips -- and /* */ comments so they cannot hide keywords', () => {
    expect(rules('x.sql', '-- DELETE FROM t\nSELECT 1')).toEqual([])
    expect(rules('x.sql', '/* DROP TABLE t */ SELECT 1')).toEqual([])
    expect(rules('x.sql', 'DROP TABLE t -- trailing comment')).toContain('drop')
  })

  it('does not treat DR/**/OP as destructive (not valid SQLite; audit-refuted premise)', () => {
    expect(rules('x.sql', 'DR/**/OP TABLE t')).toEqual([])
  })

  it('string literals cannot forge keywords', () => {
    expect(rules('x.sql', "INSERT INTO `t` (`body`) VALUES ('please DELETE FROM prod; UPDATE x SET y=1')")).toEqual([])
  })

  it('fails closed on unterminated quotes/comments', () => {
    expect(rules('x.sql', "UPDATE t SET a = 'oops")).toContain('unparseable')
    expect(rules('x.sql', '/* never closed DROP TABLE t')).toContain('unparseable')
    expect(rules('x.sql', 'ALTER TABLE `t RENAME TO x')).toContain('unparseable')
  })

  it('escaped quotes inside literals do not break tokenizing', () => {
    const v = classifySql('x.sql', "INSERT INTO t VALUES ('it''s fine'); DELETE FROM t")
    expect(v.status).toBe('destructive')
    expect(v.findings.map((f) => f.rule)).toEqual(['delete'])
  })
})

describe('classify-migrations: normalizeSql', () => {
  it('replaces every identifier form with resolvable placeholders', () => {
    const { text, identifiers } = normalizeSql('UPDATE "a" SET [b] = `c`.`d`')
    expect(text).toBe('UPDATE __QID0Q__ SET __QID1Q__ = __QID2Q__.__QID3Q__')
    expect([...identifiers.values()]).toEqual(['a', 'b', 'c', 'd'])
  })

  it('unescapes doubled quote characters', () => {
    const { identifiers } = normalizeSql('SELECT "a""b", [c]]d], `e``f`')
    expect([...identifiers.values()]).toEqual(['a"b', 'c]d', 'e`f'])
  })
})

describe('classify-migrations: repo migrations regression', () => {
  const dir = join(import.meta.dir, '..', 'apps', 'api', 'drizzle', 'migrations')

  it('classifies the real backtick-quoting migrations (0010/0015 additive)', () => {
    const report = classifyMigrations(dir, [
      '0010_tenant_locale_catalog.sql',
      '0015_tenant_scope_hardening.sql',
      '0033_tenant_columns_backfill.sql',
    ])
    expect(report.destructive).toEqual([])
    expect(report.verdicts.every((v) => v.status === 'additive')).toBe(true)
  })

  it('classifies known destructive applied migrations (0032 dedupe drops dupes)', () => {
    const report = classifyMigrations(dir, ['0032_dedupe_unique_indexes.sql'])
    expect(report.destructive).toEqual(['0032_dedupe_unique_indexes.sql'])
  })

  it('pins the round-2 migration batch verdicts (guarded rebuilds MUST be human-approved)', () => {
    // 0036/0037 are guarded TABLE REBUILDS (DROP TABLE + ALTER TABLE ... RENAME TO).
    // They are EXPECTED to be classified destructive so the deploy job halts and a
    // human approves via allow_destructive_migrations. If a future edit makes them
    // additive, this test fails — that is the gate, not a nuisance.
    const rebuilds = classifyMigrations(dir, ['0036_r2_gc_tenant_unique.sql', '0037_dead_deliveries_tenant_id.sql'])
    expect(rebuilds.destructive.sort()).toEqual([
      '0036_r2_gc_tenant_unique.sql',
      '0037_dead_deliveries_tenant_id.sql',
    ])
    for (const verdict of rebuilds.verdicts) {
      const rules = verdict.findings.filter((f) => f.destructive).map((f) => f.rule)
      expect(rules).toContain('drop')
      expect(rules).toContain('alter-rename')
    }
    // 0035/0038 are pure additive index batches and must stay auto-appliable.
    const additive = classifyMigrations(dir, [
      '0035_cache_tags_created_at_idx.sql',
      '0038_queue_hot_path_indexes.sql',
    ])
    expect(additive.destructive).toEqual([])
  })

  it('runs over every .sql file without throwing', () => {
    const report = classifyMigrations(
      dir,
      readdirSync(dir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
    )
    for (const verdict of report.verdicts) expect(['additive', 'destructive']).toContain(verdict.status)
  })
})

describe('classify-migrations: pending-list + CLI contract (workflow consumption)', () => {
  it('parses the pending-migrations.json shapes the workflows emit', () => {
    expect(pendingNamesFromJson(['a.sql', { name: 'b.sql', status: 'Pending' }])).toEqual(['a.sql', 'b.sql'])
    expect(pendingNamesFromJson({ migrations: [{ name: 'c.sql', status: 'Applied' }] })).toEqual([])
    expect(pendingNamesFromJson([{ name: 'd.sql' }])).toEqual(['d.sql'])
  })

  const withTmp = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-mig-'))
    try {
      fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('writes the structured verdict file and exits 0 for additive sets', () =>
    withTmp((tmp) => {
      const migDir = mkdirLike(join(tmp, 'migrations'))
      writeFileSync(join(migDir, '0001_add.sql'), 'ALTER TABLE `t` ADD `c` text;')
      const pending = join(tmp, 'pending.json')
      writeFileSync(pending, JSON.stringify([{ name: '0001_add.sql', status: 'Pending' }]))
      const out = join(tmp, 'classification.json')
      const result = runClassifyCli(['--pending', pending, '--migrations-dir', migDir, '--out', out])
      expect(result.exitCode).toBe(0)
      const parsed = JSON.parse(readFileSync(out, 'utf8'))
      expect(parsed.pending).toEqual(['0001_add.sql'])
      expect(parsed.destructive).toEqual([])
      expect(parsed.verdicts[0].status).toBe('additive')
    }))

  it('exits 1 on destructive unless --allow-destructive', () =>
    withTmp((tmp) => {
      const migDir = mkdirLike(join(tmp, 'migrations'))
      writeFileSync(join(migDir, '0002_backtick_update.sql'), 'UPDATE `assets` SET `x` = 1')
      const pending = join(tmp, 'pending.json')
      writeFileSync(pending, JSON.stringify(['0002_backtick_update.sql']))
      const blocked = runClassifyCli(['--pending', pending, '--migrations-dir', migDir])
      expect(blocked.exitCode).toBe(1)
      expect(blocked.report?.destructive).toEqual(['0002_backtick_update.sql'])
      const allowed = runClassifyCli(['--pending', pending, '--migrations-dir', migDir, '--allow-destructive'])
      expect(allowed.exitCode).toBe(0)
    }))

  it('exits 2 when a pending file is missing from the checkout', () =>
    withTmp((tmp) => {
      const migDir = mkdirLike(join(tmp, 'migrations'))
      const pending = join(tmp, 'pending.json')
      writeFileSync(pending, JSON.stringify(['ghost.sql']))
      expect(runClassifyCli(['--pending', pending, '--migrations-dir', migDir]).exitCode).toBe(2)
    }))
})

describe('classify-migrations: row-replacing writes and blind guards (round-3 tightening)', () => {
  it('flags INSERT OR REPLACE, which silently overwrites existing rows', () => {
    const sql = 'INSERT OR REPLACE INTO entries (id, slug) VALUES (1, "a")'
    expect(rules('x.sql', sql)).toContain('insert-or-replace')
    expect(classifySql('x.sql', sql).status).toBe('destructive')
  })

  it('flags an upsert DO UPDATE leg but leaves DO NOTHING additive', () => {
    expect(
      rules('u.sql', 'INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET x = 1')
    ).toContain('upsert-do-update')
    expect(rules('n.sql', 'INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO NOTHING')).toEqual([])
  })

  it('treats a wholly tautological WHERE as unguarded', () => {
    expect(rules('a.sql', 'UPDATE entries SET status = "draft" WHERE 1 = 1')).toContain(
      'update-tautological-where'
    )
    expect(rules('b.sql', 'UPDATE entries SET status = "draft" WHERE true')).toContain(
      'update-tautological-where'
    )
  })

  it('keeps a bounded `WHERE 1=1 AND <predicate>` reviewable rather than destructive', () => {
    // Generated SQL commonly prefixes `1=1` to make optional predicates easy to
    // append; treating that as unguarded would block legitimate backfills.
    const verdict = classifySql('c.sql', 'UPDATE entries SET x = 1 WHERE 1 = 1 AND tenant_id = "t"')
    expect(verdict.status).toBe('additive')
    expect(verdict.findings.map((f) => f.rule)).toContain('update-with-where')
  })

  it('catches an object drop that is not at the statement head', () => {
    expect(rules('d.sql', 'CREATE TRIGGER t BEFORE INSERT ON a BEGIN DROP TABLE legacy; END')).toContain('drop')
  })

  it('does not forge a drop finding from the words inside a quoted value', () => {
    expect(rules('q.sql', "INSERT INTO t (label) VALUES ('drop table evidence')")).toEqual([])
  })
})

function mkdirLike(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}
