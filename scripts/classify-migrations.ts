/**
 * D1 migration destructive-SQL classifier.
 *
 * WHY: the release pipelines (deploy-production.yml / deploy-staging.yml)
 * auto-apply pending migrations unless they are classified destructive. The
 * original inline heredoc classifier regex-matched raw file text, so SQLite's
 * bracketed (`[x]`) and backtick (`` `x` ``) identifier quoting — the form
 * drizzle-kit actually emits for this repository (see
 * apps/api/drizzle/migrations/0010_tenant_locale_catalog.sql) — fell outside
 * the character classes and `` UPDATE `assets` SET `` was classified additive.
 * This module replaces that heredoc with a real, unit-tested tokenizer:
 *
 *   - strips `--` line comments and slash-star block comments,
 *   - replaces string literals (`'...'`) with a neutral placeholder,
 *   - replaces all four SQLite identifier forms (bare, "double-quoted",
 *     [bracketed], `backtick`) with placeholder tokens whose CONTENTS can no
 *     longer forge or hide keywords, while keeping the identifier resolvable
 *     (e.g. for `ON <table>` extraction),
 *   - splits statements on top-level `;` and applies keyword rules per
 *     statement.
 *
 * Destructive rules (fail-closed):
 *   - TRUNCATE (any)
 *   - DELETE (any, with or without WHERE)
 *   - UPDATE without WHERE, or with a wholly tautological WHERE (`1=1`, `TRUE`)
 *   - DROP (any statement starting with DROP, and any DROP TABLE|INDEX|VIEW|
 *     TRIGGER|COLUMN appearing inside a statement)
 *   - ALTER TABLE ... DROP / RENAME
 *   - INSERT OR REPLACE, and ON CONFLICT ... DO UPDATE (row-replacing writes)
 *   - CREATE UNIQUE INDEX ON a table this file does not create (data-
 *     dependent failure: unique constraint on populated columns)
 *   - unparseable input (unterminated comment/quote) is destructive, not
 *     silently skipped.
 *
 * UPDATE ... WHERE with a real predicate is reported as a non-destructive
 * `update-with-where` finding (per policy: guarded data mutation like backfills
 * may auto-apply), but it is still surfaced in the verdict for human review.
 * "Guarded" means only that a non-tautological predicate is present — it is not
 * a claim that the row count is small or that the predicate is correct.
 *
 * NOTE (audit findings that are deliberately NOT handled): comments are
 * stripped before matching (they could never hide keywords here), and
 * keyword-splitting like DR-block-comment-OP is not valid SQLite, so it is
 * not classified destructive.
 *
 * CLI (used by both deploy workflows):
 *   bun scripts/classify-migrations.ts \
 *     --pending pending-migrations.json \
 *     --migrations-dir apps/api/drizzle/migrations \
 *     --out migration-classification.json [--allow-destructive]
 *
 * Exit codes: 0 = safe to auto-apply (or destructive explicitly allowed),
 * 1 = destructive migrations detected and not allowed, 2 = input error.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export type DestructiveRule =
  | 'truncate'
  | 'delete'
  | 'update-without-where'
  | 'drop'
  | 'alter-drop'
  | 'alter-rename'
  | 'insert-or-replace'
  | 'upsert-do-update'
  | 'update-tautological-where'
  | 'create-unique-index-existing-table'
  | 'unparseable'

export type StatementFinding = {
  rule: DestructiveRule | 'update-with-where'
  destructive: boolean
  statement: string
  detail?: string
}

export type MigrationVerdict = {
  file: string
  status: 'additive' | 'destructive'
  findings: StatementFinding[]
}

export type ClassificationReport = {
  pending: string[]
  destructive: string[]
  verdicts: MigrationVerdict[]
}

/**
 * Replace quoted regions (string literals + the three quoted identifier
 * forms) with placeholder tokens. Returns the normalized SQL and a map from
 * placeholder token to the unescaped identifier text. Throws on unterminated
 * comments/quotes so the caller can fail closed.
 */
export function normalizeSql(sql: string): { text: string; identifiers: Map<string, string> } {
  const identifiers = new Map<string, string>()
  let out = ''
  let i = 0
  let identSeq = 0
  const nextPlaceholder = (inner: string) => {
    const token = `__QID${identSeq}Q__`
    identifiers.set(token, inner)
    identSeq += 1
    return token
  }

  while (i < sql.length) {
    const ch = sql[i]
    const two = sql.slice(i, i + 2)

    if (two === '--') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? sql.length : nl
      out += ' '
      continue
    }
    if (two === '/*') {
      const end = sql.indexOf('*/', i + 2)
      if (end === -1) throw new Error('unterminated /* */ block comment')
      i = end + 2
      out += ' '
      continue
    }
    if (ch === "'") {
      let j = i + 1
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2
            continue
          }
          break
        }
        j += 1
      }
      if (j >= sql.length) throw new Error(`unterminated string literal near offset ${i}`)
      i = j + 1
      out += "''"
      continue
    }
    if (ch === '"' || ch === '`') {
      let j = i + 1
      let inner = ''
      let closed = false
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            inner += ch
            j += 2
            continue
          }
          closed = true
          break
        }
        inner += sql[j]
        j += 1
      }
      if (!closed) throw new Error(`unterminated quoted identifier near offset ${i}`)
      i = j + 1
      out += nextPlaceholder(inner)
      continue
    }
    if (ch === '[') {
      let j = i + 1
      let inner = ''
      let closed = false
      while (j < sql.length) {
        if (sql[j] === ']') {
          if (sql[j + 1] === ']') {
            inner += ']'
            j += 2
            continue
          }
          closed = true
          break
        }
        inner += sql[j]
        j += 1
      }
      if (!closed) throw new Error(`unterminated [bracketed] identifier near offset ${i}`)
      i = j + 1
      out += nextPlaceholder(inner)
      continue
    }
    out += ch
    i += 1
  }
  return { text: out, identifiers }
}

/** Split normalized SQL into statements on top-level semicolons. */
export function splitStatements(normalized: string): string[] {
  return normalized
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 0)
}

/** Resolve an `ON <table>` target token to its identifier text. */
function tableFromToken(token: string | undefined, identifiers: Map<string, string>): string {
  if (!token) return ''
  if (token.startsWith('__QID')) return (identifiers.get(token) ?? token).toLowerCase()
  return token.replace(/^["'`[]|["'`\]]$/g, '').toLowerCase()
}

/** Tables created anywhere in the (normalized) file. */
export function createdTables(normalized: string, identifiers: Map<string, string>): Set<string> {
  const tables = new Set<string>()
  const re = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(__QID\d+Q__|[A-Za-z_][\w$]*)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(normalized))) tables.add(tableFromToken(m[1], identifiers))
  return tables
}

/**
 * Classify one statement (already normalized, whitespace collapsed).
 * Returns findings; empty array means additive.
 */
export function classifyStatement(
  statement: string,
  identifiers: Map<string, string>,
  fileCreatedTables: Set<string>
): StatementFinding[] {
  const findings: StatementFinding[] = []
  const head = (statement.split(' ', 1)[0] ?? '').toUpperCase()
  const snippet = statement.length > 160 ? `${statement.slice(0, 157)}...` : statement
  // FK referential-action clauses (`... REFERENCES t ON DELETE CASCADE` inside
  // CREATE TABLE / ALTER TABLE ADD) legitimately contain DELETE/UPDATE words
  // but mutate nothing; strip them. Real DML (`DELETE FROM x` in a trigger
  // body) never appears as `ON DELETE CASCADE`, so it survives the strip.
  const dmlText = statement.replace(
    /\bON\s+(?:DELETE|UPDATE|INSERT|REPLACE)\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION)/gi,
    ' '
  )

  if (head === 'TRUNCATE' || /\bTRUNCATE\b/i.test(dmlText)) {
    findings.push({ rule: 'truncate', destructive: true, statement: snippet })
  }

  if (/\bDELETE\b/i.test(dmlText)) {
    findings.push({ rule: 'delete', destructive: true, statement: snippet })
  }

  if (head === 'DROP') findings.push({ rule: 'drop', destructive: true, statement: snippet })

  // Head-only matching is blind to a chunk that merely CONTAINS an object drop
  // (a trigger body, a compound statement). Match the object-form keywords
  // anywhere instead; keyword-targeted rather than bare `\bDROP\b` so quoted
  // values cannot forge a finding. ALTER is excluded — it reports alter-drop.
  if (head !== 'DROP' && head !== 'ALTER' && /\bDROP\s+(TABLE|INDEX|VIEW|TRIGGER|COLUMN)\b/i.test(dmlText)) {
    findings.push({ rule: 'drop', destructive: true, statement: snippet })
  }

  // Row-replacing writes are the INSERT-shaped equivalent of an unguarded
  // UPDATE: existing rows are silently overwritten, and an upsert's DO UPDATE
  // leg can clobber the row it was meant to preserve.
  if (/\bINSERT\s+OR\s+REPLACE\b/i.test(dmlText)) {
    findings.push({ rule: 'insert-or-replace', destructive: true, statement: snippet })
  }
  if (/\bON\s+CONFLICT\b.*\bDO\s+UPDATE\b/i.test(dmlText)) {
    findings.push({ rule: 'upsert-do-update', destructive: true, statement: snippet })
  }

  if (/\bUPDATE\b/i.test(dmlText)) {
    const whereClause = statement.match(/\bWHERE\b(.*)$/i)?.[1] ?? ''
    // Presence of a WHERE was counted as a guard, so `WHERE 1=1` shipped as
    // review-only. Only a predicate that is *entirely* tautological counts as
    // unguarded — `WHERE 1=1 AND tenant_id = ?` is still bounded.
    if (/\bWHERE\b/i.test(statement) && /^\s*(?:1\s*=\s*1|TRUE)\s*$/i.test(whereClause)) {
      findings.push({ rule: 'update-tautological-where', destructive: true, statement: snippet })
    } else if (/\bWHERE\b/i.test(statement)) {
      findings.push({ rule: 'update-with-where', destructive: false, statement: snippet })
    } else {
      findings.push({ rule: 'update-without-where', destructive: true, statement: snippet })
    }
  }

  if (head === 'ALTER') {
    // SQLite ALTER supports only ADD / RENAME / DROP. Quoted identifiers are
    // already QID placeholders, so RENAME/DROP keyword matches cannot be
    // forged by (or hidden inside) identifier text.
    if (/\bDROP\b/i.test(statement)) {
      findings.push({ rule: 'alter-drop', destructive: true, statement: snippet })
    }
    if (/\bRENAME\b/i.test(statement)) {
      findings.push({ rule: 'alter-rename', destructive: true, statement: snippet })
    }
  }

  if (head === 'CREATE' && /\bUNIQUE\b/i.test(statement) && /\bINDEX\b/i.test(statement)) {
    const on = statement.match(/\bON\s+(__QID\d+Q__|[A-Za-z_][\w$]*)/i)
    const table = tableFromToken(on?.[1], identifiers)
    if (table && !fileCreatedTables.has(table)) {
      findings.push({
        rule: 'create-unique-index-existing-table',
        destructive: true,
        statement: snippet,
        detail: `unique index targets pre-existing table "${table}" (duplicate rows make apply fail)`,
      })
    }
  }

  return findings
}

/** Classify the SQL text of one migration file. `file` is for the verdict. */
export function classifySql(file: string, sql: string): MigrationVerdict {
  let normalized: string
  let identifiers: Map<string, string>
  try {
    ;({ text: normalized, identifiers } = normalizeSql(sql))
  } catch (err) {
    return {
      file,
      status: 'destructive',
      findings: [
        {
          rule: 'unparseable',
          destructive: true,
          statement: '',
          detail: err instanceof Error ? err.message : String(err),
        },
      ],
    }
  }
  const newTables = createdTables(normalized, identifiers)
  const findings: StatementFinding[] = []
  for (const statement of splitStatements(normalized)) {
    findings.push(...classifyStatement(statement, identifiers, newTables))
  }
  return {
    file,
    status: findings.some((f) => f.destructive) ? 'destructive' : 'additive',
    findings,
  }
}

/** Read the pending-migrations.json shape produced by the deploy workflows. */
export function pendingNamesFromJson(raw: unknown): string[] {
  const entries = Array.isArray(raw) ? raw : ((raw as { migrations?: unknown[] })?.migrations ?? [])
  const pending = (entries as Array<string | { name?: string; status?: string }>).filter((e) =>
    typeof e === 'string' ? true : !e.status || /pending|not applied|unapplied/i.test(String(e.status))
  )
  return pending.map((e) => (typeof e === 'string' ? e : String(e.name ?? ''))).filter(Boolean)
}

export function classifyMigrations(migrationsDir: string, names: string[]): ClassificationReport {
  const verdicts = names.map((name) => {
    const path = isAbsolute(name) ? name : join(migrationsDir, name)
    if (!existsSync(path)) throw new Error(`migration file missing from checkout: ${path}`)
    return classifySql(name, readFileSync(path, 'utf8'))
  })
  return {
    pending: names,
    destructive: verdicts.filter((v) => v.status === 'destructive').map((v) => v.file),
    verdicts,
  }
}

export interface CliResult {
  exitCode: number
  report?: ClassificationReport
  error?: string
}

export function runClassifyCli(args: string[]): CliResult {
  const readValue = (flag: string): string | undefined => {
    const inline = args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1)
    if (inline !== undefined) return inline
    const idx = args.indexOf(flag)
    return idx === -1 ? undefined : args[idx + 1]
  }
  const allowDestructive =
    args.includes('--allow-destructive') || process.env.EDGECMS_ALLOW_DESTRUCTIVE === 'true'
  const pendingFile = readValue('--pending')
  const migrationsDir = readValue('--migrations-dir') ?? 'apps/api/drizzle/migrations'
  const outFile = readValue('--out')

  let names: string[]
  if (pendingFile) {
    if (!existsSync(pendingFile)) return { exitCode: 2, error: `pending list not found: ${pendingFile}` }
    try {
      names = pendingNamesFromJson(JSON.parse(readFileSync(pendingFile, 'utf8')))
    } catch (err) {
      return { exitCode: 2, error: `invalid pending list JSON: ${err instanceof Error ? err.message : String(err)}` }
    }
  } else {
    names = args.filter((a) => a.endsWith('.sql') || a.endsWith('.sql/'))
    if (names.length === 0) return { exitCode: 2, error: 'nothing to classify: pass --pending <file> or .sql paths' }
  }

  let report: ClassificationReport
  try {
    report = classifyMigrations(migrationsDir, names)
  } catch (err) {
    return { exitCode: 2, error: err instanceof Error ? err.message : String(err) }
  }

  if (outFile) writeFileSync(outFile, JSON.stringify(report, null, 2))
  console.log(`Pending migrations: ${report.pending.length === 0 ? '<none>' : report.pending.join(', ')}`)
  for (const verdict of report.verdicts) {
    for (const finding of verdict.findings) {
      console.log(
        `  [${finding.destructive ? 'DESTRUCTIVE' : 'review'}] ${verdict.file}: ${finding.rule}${finding.detail ? ` — ${finding.detail}` : ''}`
      )
    }
  }

  if (report.destructive.length === 0) {
    console.log('Classification: all pending migrations additive — safe to auto-apply.')
    return { exitCode: 0, report }
  }

  console.log(`Non-additive migrations detected: ${report.destructive.join(', ')}`)
  if (!allowDestructive) {
    console.error(
      'Refusing to auto-apply non-additive migrations. Review migration-classification.json, then ' +
        're-run the workflow with allow_destructive_migrations=true (environment approval required).'
    )
    return { exitCode: 1, report }
  }
  console.warn('WARNING: allow-destructive override active — proceeding behind the environment gate.')
  return { exitCode: 0, report }
}

if (import.meta.main) {
  const result = runClassifyCli(process.argv.slice(2))
  if (result.error) console.error(`classify-migrations: ${result.error}`)
  process.exit(result.exitCode)
}
