/**
 * Real-SQL D1 test harness.
 *
 * The legacy `createMockD1()` in ./mock-env is a null-object: `prepare()`
 * discards the SQL, `first()` always resolves null and `all()` always resolves
 * `{ results: [] }`. No assertion written against it can catch a dropped
 * `WHERE tenant_id = ?` — every scoped query "passes" because the mock returns
 * nothing regardless of the SQL.
 *
 * `createRealD1()` backs the same D1 surface with a real SQLite engine and
 * applies the actual Drizzle migrations from `apps/api/drizzle/migrations/*.sql`
 * in filename order. It is a drop-in for the mock's `db` surface
 * (`prepare/bind/first/all/run/raw` + `batch/exec/dump`) and can be wrapped with
 * `createDb()` from `@/database/db` to exercise repositories against genuine SQL
 * semantics (WHERE filtering, JOINs, UNIQUE constraints, RETURNING, `sql`
 * expressions, transactions).
 *
 * Backend: prefers `@libsql/client` (the declared devDep) and falls back to the
 * built-in `bun:sqlite` when libsql is not resolvable in the current install.
 * Both are real SQLite; the D1 surface and migration application are identical.
 * The libsql module is loaded through a variable-specifier dynamic import so a
 * missing optional install never breaks typecheck or module load.
 *
 * The legacy mock stays exported from ./mock-env for tests that only need a
 * binding placeholder; this harness lives alongside it.
 *
 * NOTE: a full miniflare/workerd harness (real Durable Objects + Queues) is a
 * follow-up. This harness covers the D1 surface only; DO/Queue bindings should
 * still be mocked (see createMockDurableObjectNamespace / createMockQueue).
 */
import { Database as BunSqlite } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Default migrations directory, resolved relative to this file. */
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../drizzle/migrations/', import.meta.url))

/** Normalized result of a single statement, backend-agnostic. */
export interface BackendResult {
  /** Output column names in SELECT order. */
  columns: string[]
  /** Row values in column order (array form). */
  rows: unknown[][]
  rowsAffected: number
  lastInsertRowid: number
}

interface SqlBackend {
  readonly kind: 'libsql' | 'bun:sqlite'
  execute(sql: string, args: unknown[]): Promise<BackendResult>
  executeMultiple(sql: string): Promise<void>
  batch(stmts: { sql: string; args: unknown[] }[]): Promise<BackendResult[]>
  close(): void
}

export interface CreateRealD1Options {
  /** Override the migrations directory (defaults to apps/api/drizzle/migrations). */
  migrationsDir?: string
  /** Apply migrations on create (default true). Set false for an empty DB. */
  migrate?: boolean
  /**
   * SQLite URL (default 'file::memory:').
   *
   * DO NOT "simplify" this default. Verified empirically on bun 1.4.4 +
   * @libsql/client 0.17.4 (macOS arm64):
   *  - `file::memory:` is a PRIVATE, PER-CONNECTION store, not a process-wide
   *    shared one. Six simultaneous `createRealD1()` instances each saw only
   *    their own rows; sequential create/insert/close/re-create cycles never
   *    resurrected a previous instance's data; a row written through instance A
   *    was not visible through B ("no such table"). So the default needs no
   *    unique-name scheme — instances are already isolated by construction.
   *  - The knob that DOES control sharing is the URL path: two instances given
   *    the SAME explicit `file:/abs/path.sqlite` share rows (by design — this is
   *    the documented way to get a persistent store across instances). Passing a
   *    distinct path per instance restores isolation.
   *  - `bun:sqlite` with `:memory:` is likewise private per connection.
   */
  url?: string
  /** Force a backend (default: libsql when available, else bun:sqlite). */
  backend?: 'libsql' | 'bun:sqlite'
}

export interface RealD1Harness {
  /** Drop-in D1Database backed by real SQLite. Pass to createDb() for Drizzle. */
  db: D1Database
  /** Which engine backs this harness. */
  backendKind: 'libsql' | 'bun:sqlite'
  /** Run a statement directly (seeding / schema inspection). */
  execute(sql: string, args?: unknown[]): Promise<BackendResult>
  /** Close the underlying database and release resources. */
  close: () => void
}

/**
 * Create a real-SQL D1 harness with all migrations applied.
 *
 * @example
 * ```ts
 * const harness = await createRealD1()
 * const db = createDb(harness.db)
 * // ... seed via repositories or harness.execute ...
 * harness.close()
 * ```
 */
export async function createRealD1(options: CreateRealD1Options = {}): Promise<RealD1Harness> {
  const backend = await createBackend(options.url ?? 'file::memory:', options.backend)
  try {
    if (options.migrate !== false) {
      await applyMigrations(backend, options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR)
    }
  } catch (err) {
    backend.close()
    throw err
  }
  return {
    db: createD1Surface(backend),
    backendKind: backend.kind,
    execute: (sql, args = []) => backend.execute(sql, args),
    close: () => backend.close(),
  }
}

/**
 * Apply every `*.sql` migration in `dir` in filename order.
 *
 * Uses `executeMultiple` per file because migrations are NOT uniform: some use
 * Drizzle's `--> statement-breakpoint` markers, others (e.g. RBAC / AI-import)
 * are plain multi-statement SQL. `executeMultiple` runs all statements in a
 * file; the breakpoint markers are SQL line comments (`--`) and are ignored.
 */
export async function applyMigrations(
  backend: SqlBackend,
  dir: string = DEFAULT_MIGRATIONS_DIR
): Promise<void> {
  for (const file of listMigrationFiles(dir)) {
    const sql = readFileSync(join(dir, file), 'utf8')
    try {
      await backend.executeMultiple(sql)
    } catch (err) {
      throw new Error(
        `Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
}

/** List migration filenames in application order (runtime discovery). */
export function listMigrationFiles(dir: string = DEFAULT_MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
}

function normalizeParam(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

async function createBackend(
  url: string,
  forced?: 'libsql' | 'bun:sqlite'
): Promise<SqlBackend> {
  if (forced !== 'bun:sqlite') {
    // Variable specifier keeps this a runtime-only optional load: tsc does not
    // statically resolve it, so a missing libsql install never breaks typecheck.
    const specifier = '@libsql/client'
    const mod = (await import(specifier).catch(() => null)) as {
      createClient?: (config: Record<string, unknown>) => LibsqlClient
    } | null
    if (mod?.createClient) {
      return createLibsqlBackend(mod.createClient, url)
    }
    if (forced === 'libsql') {
      throw new Error('@libsql/client is not resolvable in this install')
    }
  }
  return createBunSqliteBackend(url)
}

/** Minimal structural type for the libsql client (avoids static type import). */
interface LibsqlResultSet {
  columns: string[]
  rows: Array<Record<string | number, unknown>>
  rowsAffected: number
  lastInsertRowid: bigint | number | undefined
}
interface LibsqlClient {
  execute(stmt: { sql: string; args?: unknown[] }): Promise<LibsqlResultSet>
  executeMultiple(sql: string): Promise<void>
  batch(
    stmts: Array<{ sql: string; args?: unknown[] }>,
    mode?: string
  ): Promise<LibsqlResultSet[]>
  close(): void
}

function normalizeLibsql(rs: LibsqlResultSet): BackendResult {
  return {
    columns: rs.columns,
    rows: rs.rows.map((row) => rs.columns.map((_, i) => row[i])),
    rowsAffected: rs.rowsAffected,
    lastInsertRowid: rs.lastInsertRowid != null ? Number(rs.lastInsertRowid) : 0,
  }
}

function createLibsqlBackend(
  createClient: (config: Record<string, unknown>) => LibsqlClient,
  url: string
): SqlBackend {
  const client = createClient({ url, intMode: 'number' })
  return {
    kind: 'libsql',
    async execute(sql, args) {
      return normalizeLibsql(await client.execute({ sql, args: args.map(normalizeParam) }))
    },
    async executeMultiple(sql) {
      await client.executeMultiple(sql)
    },
    async batch(stmts) {
      const results = await client.batch(
        stmts.map((s) => ({ sql: s.sql, args: s.args.map(normalizeParam) })),
        'write'
      )
      return results.map(normalizeLibsql)
    },
    close: () => client.close(),
  }
}

function createBunSqliteBackend(url: string): SqlBackend {
  const path = url === 'file::memory:' ? ':memory:' : url.replace(/^file:/, '')
  const db = new BunSqlite(path)
  // PLATFORM SEMANTICS, verified on bun 1.4.4 (macOS arm64): a fresh
  // `new Database(...)` reports `PRAGMA foreign_keys = 0`, whereas the libsql
  // backend used by default reports 1. Real Cloudflare D1 enforces foreign keys
  // (see the note at the top of drizzle/migrations/0032_dedupe_unique_indexes.sql
  // and `freshDb()` in src/database/migrations-reentrancy.test.ts, which sets the
  // same pragma by hand). Without this line, `createBackend()`'s silent
  // libsql-when-available / bun:sqlite-otherwise choice would decide whether
  // ON DELETE CASCADE fires and whether an FK-violating INSERT throws -- so the
  // very same test file would pass or fail depending on how @libsql/client
  // happens to resolve in the current install. Keep the two backends aligned.
  db.exec('PRAGMA foreign_keys = ON;')

  function runStmt(sql: string, args: unknown[]): BackendResult {
    const stmt = db.query(sql)
    const params = args.map(normalizeParam)
    // A non-empty column set means the statement yields rows (SELECT, PRAGMA,
    // or INSERT/UPDATE/DELETE ... RETURNING). Stepping it via values() executes
    // the statement and returns array-form rows. Otherwise it is a pure write.
    if (stmt.columnNames.length > 0) {
      const rows = (stmt.values as (...bindings: unknown[]) => unknown[][])(...params)
      return { columns: stmt.columnNames, rows, rowsAffected: 0, lastInsertRowid: 0 }
    }
    const result = (stmt.run as (...bindings: unknown[]) => { changes: number | bigint; lastInsertRowid: number | bigint })(...params)
    return {
      columns: [],
      rows: [],
      rowsAffected: Number(result.changes),
      lastInsertRowid: Number(result.lastInsertRowid),
    }
  }

  return {
    kind: 'bun:sqlite',
    async execute(sql, args) {
      return runStmt(sql, args)
    },
    async executeMultiple(sql) {
      db.exec(sql)
    },
    async batch(stmts) {
      db.exec('BEGIN')
      try {
        const results = stmts.map((s) => runStmt(s.sql, s.args))
        db.exec('COMMIT')
        return results
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    close: () => db.close(),
  }
}

function rowToObject(columns: string[], row: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  columns.forEach((key, i) => {
    out[key] = row[i]
  })
  return out
}

function toMeta(result: BackendResult) {
  return {
    duration: 0,
    size_after: 0,
    rows_read: result.rows.length,
    rows_written: result.rowsAffected,
    last_row_id: result.lastInsertRowid,
    changes: result.rowsAffected,
  }
}

function toD1Result(result: BackendResult) {
  return {
    results: result.rows.map((row) => rowToObject(result.columns, row)),
    success: true as const,
    meta: toMeta(result),
  }
}

/** A prepared statement carrying SQL + bound params, executed lazily. */
class RealD1Statement {
  constructor(
    private readonly backend: SqlBackend,
    readonly sql: string,
    readonly params: unknown[]
  ) {}

  bind(...params: unknown[]): RealD1Statement {
    return new RealD1Statement(this.backend, this.sql, params)
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const result = await this.backend.execute(this.sql, this.params)
    const row = result.rows[0]
    if (!row) return null
    if (colName !== undefined) {
      const idx = result.columns.indexOf(colName)
      return (idx >= 0 ? row[idx] : null) as T
    }
    return rowToObject(result.columns, row) as T
  }

  async all<T = Record<string, unknown>>(): Promise<{
    results: T[]
    success: boolean
    meta: ReturnType<typeof toMeta>
  }> {
    const result = await this.backend.execute(this.sql, this.params)
    return toD1Result(result) as { results: T[]; success: boolean; meta: ReturnType<typeof toMeta> }
  }

  async run(): Promise<{ results: unknown[]; success: boolean; meta: ReturnType<typeof toMeta> }> {
    const result = await this.backend.execute(this.sql, this.params)
    return { results: [], success: true, meta: toMeta(result) }
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const result = await this.backend.execute(this.sql, this.params)
    return result.rows as T[]
  }
}

function createD1Surface(backend: SqlBackend): D1Database {
  const surface = {
    prepare(sql: string) {
      return new RealD1Statement(backend, sql, [])
    },
    async batch(statements: RealD1Statement[]) {
      const results = await backend.batch(statements.map((s) => ({ sql: s.sql, args: s.params })))
      return results.map((r) => toD1Result(r))
    },
    async exec(sql: string) {
      await backend.executeMultiple(sql)
      const count = sql
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && !s.startsWith('--')).length
      return { count, duration: 0 }
    },
    async dump() {
      return new ArrayBuffer(0)
    },
  }
  return surface as unknown as D1Database
}