/**
 * R6-E: the four append-only tables (change_log, audit_log, processed_commands,
 * schema_snapshots) had NO prune path anywhere in the API — every row was
 * permanent. These tests run against the real-SQL D1 harness
 * (apps/api/test-utils/real-d1.ts, actual migrations) so "survived" means the row
 * is still in SQLite, not that a mock was called.
 *
 * Failing-first baseline: before `append-only-retention.service.ts` existed there
 * was nothing to import, and per table the aged rows could not be selected for
 * deletion by anything. Each "prune path exists" assertion below fails on the
 * pre-fix tree.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { and, desc, eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { auditLog, changeLog, processedCommands, schemaSnapshots } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import {
  APPEND_ONLY_DELETE_BATCH_SIZE,
  APPEND_ONLY_RETENTION_DEFAULTS,
  APPEND_ONLY_TABLES,
  PROCESSED_COMMANDS_MIN_MAX_AGE_DAYS,
  previewAppendOnlyRetention,
  pruneAppendOnlyTables,
} from './append-only-retention.service'

const DAY = 24 * 60 * 60 * 1000
const TENANT_A = 'tenant-a'
const TENANT_B = 'tenant-b'

/** First prune result, typed (tsconfig has noUncheckedIndexedAccess). */
function head(results: Awaited<ReturnType<typeof pruneAppendOnlyTables>>) {
  const first = results[0]
  if (!first) throw new Error('prune returned no result for the requested table')
  return first
}

function age(days: number): string {
  return new Date(Date.now() - days * DAY).toISOString()
}

let harness: RealD1Harness
let db: Database
let dbSeq = 0

beforeEach(async () => {
  // HARNESS GOTCHA worth recording: the default `createRealD1()` URL is
  // `file::memory:`, which libsql resolves to a process-wide SHARED in-memory
  // database. Tests in one file then see each other's rows, and a keep-N boundary
  // computed from the newest row silently shifts (three tests here passed alone
  // and failed in sequence until the backend was pinned). `bun:sqlite` with
  // `file::memory:` is a genuinely private in-memory DB and leaves no file behind.
  dbSeq += 1
  harness = await createRealD1({ backend: 'bun:sqlite', url: 'file::memory:' })
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

/* ---------------------------- seeding ---------------------------- */

async function seedChangeLog(rows: Array<{ id: string; days: number; tenant: string | null }>) {
  await db.insert(changeLog).values(
    rows.map((r) => ({
      id: r.id,
      entityType: 'entry',
      entityId: `entity-${r.id}`,
      commandId: null,
      changeType: 'update',
      tenantScope: r.tenant,
      payload: null,
      timestamp: age(r.days),
    }))
  )
}

async function seedLedger(
  rows: Array<{ id: string; days: number; tenant: string | null; status?: string }>
) {
  await db.insert(processedCommands).values(
    rows.map((r) => ({
      id: r.id,
      commandType: 'updateEntry',
      payload: {},
      actor: { userId: 'u1', source: 'test' },
      result: null,
      status: r.status ?? 'success',
      tenantScope: r.tenant,
      executedAt: age(r.days),
    }))
  )
}

async function seedAudit(rows: Array<{ id: string; days: number; commandId: string }>) {
  await db.insert(auditLog).values(
    rows.map((r) => ({
      id: r.id,
      commandId: r.commandId,
      entityType: 'entry',
      entityId: 'e1',
      action: 'update',
      changes: null,
      timestamp: age(r.days),
    }))
  )
}

async function seedSnapshots(rows: Array<{ id: string; version: number; days: number; tenant: string }>) {
  await db.insert(schemaSnapshots).values(
    rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant,
      schemaVersion: r.version,
      payload: { v: r.version },
      createdAt: age(r.days),
    }))
  )
}

/* --------------------- SQL recorder (batch bound) --------------------- */

type Recorded = { sql: string; params: unknown[] }

function recordingHarness(target: RealD1Harness) {
  const log: Recorded[] = []
  const surface = {
    prepare(sql: string) {
      const statement = (params: unknown[]) => ({
        bind: (...next: unknown[]) => statement(next),
        all: async () => {
          log.push({ sql, params })
          return target.db.prepare(sql).bind(...params).all()
        },
        run: async () => {
          log.push({ sql, params })
          return target.db.prepare(sql).bind(...params).run()
        },
        first: async (col?: string) => {
          log.push({ sql, params })
          const stmt = target.db.prepare(sql).bind(...params)
          return col === undefined ? stmt.first() : stmt.first(col)
        },
        raw: async () => {
          log.push({ sql, params })
          return target.db.prepare(sql).bind(...params).raw()
        },
      })
      return statement([])
    },
    batch: (statements: unknown[]) => target.db.batch(statements as never),
    exec: (sql: string) => target.db.exec(sql),
    dump: () => target.db.dump(),
  }
  return { d1: surface as unknown as D1Database, log }
}

/* ==================================================================== */

describe('append-only retention defaults', () => {
  it('defines a policy for every append-only table', () => {
    for (const table of APPEND_ONLY_TABLES) {
      const policy = APPEND_ONLY_RETENTION_DEFAULTS[table]
      expect(typeof policy.enabled).toBe('boolean')
      expect(policy.keepLatest).toBeGreaterThan(0)
      expect(policy.maxAgeDays).toBeGreaterThan(0)
    }
  })

  it('ships the idempotency ledger DISABLED with a replay-window floor', () => {
    expect(APPEND_ONLY_RETENTION_DEFAULTS.processed_commands.enabled).toBe(false)
    expect(APPEND_ONLY_RETENTION_DEFAULTS.processed_commands.maxAgeDays).toBeGreaterThanOrEqual(
      PROCESSED_COMMANDS_MIN_MAX_AGE_DAYS
    )
  })
})

describe('prune path exists for each append-only table (dry run)', () => {
  it('change_log: aged rows are selected, recent rows are not', async () => {
    await seedChangeLog([
      { id: 'x1', days: 400, tenant: TENANT_A },
      { id: 'x2', days: 400, tenant: TENANT_A },
      { id: 'x3', days: 1, tenant: TENANT_A },
    ])
    const result = head(await previewAppendOnlyRetention(db, {
      tenantId: TENANT_A,
      tables: ['change_log'],
      config: { change_log: { maxAgeDays: 90, keepLatest: 1 } },
    }))
    expect(result.table).toBe('change_log')
    expect(result.deleted).toBe(2)
    expect(result.sampleDeletedIds).toContain('change_log:1')
    // Nothing was actually removed by a preview.
    expect((await db.select({ id: changeLog.id }).from(changeLog)).length).toBe(3)
  })

  it('audit_log: aged rows attributed to the tenant are selected', async () => {
    await seedLedger([{ id: 'cmd-old', days: 400, tenant: TENANT_A }])
    await seedAudit([
      { id: 'a1', days: 400, commandId: 'cmd-old' },
      { id: 'a2', days: 400, commandId: 'cmd-old' },
      { id: 'a3', days: 1, commandId: 'cmd-old' },
    ])
    const result = head(await previewAppendOnlyRetention(db, {
      tenantId: TENANT_A,
      tables: ['audit_log'],
      config: { audit_log: { maxAgeDays: 30, keepLatest: 1 } },
    }))
    expect(result.deleted).toBe(2)
  })

  it('schema_snapshots: aged non-latest snapshots are selected', async () => {
    await seedSnapshots([
      { id: 's1', version: 1, days: 400, tenant: TENANT_A },
      { id: 's2', version: 2, days: 400, tenant: TENANT_A },
      { id: 's3', version: 3, days: 1, tenant: TENANT_A },
    ])
    const result = head(await previewAppendOnlyRetention(db, {
      tenantId: TENANT_A,
      tables: ['schema_snapshots'],
      config: { schema_snapshots: { maxAgeDays: 90, keepLatest: 2 } },
    }))
    expect(result.deleted).toBe(1)
    expect(result.sampleDeletedIds).toContain('schema_snapshots:s1')
  })

  it('processed_commands: the mechanism exists but the default run prunes nothing', async () => {
    await seedLedger([{ id: 'cmd-ancient', days: 900, tenant: TENANT_A }])
    const result = head(await previewAppendOnlyRetention(db, {
      tenantId: TENANT_A,
      tables: ['processed_commands'],
    }))
    expect(result.enabled).toBe(false)
    expect(result.deleted).toBe(0)
    expect(result.reason).toContain('DISABLED')
  })

  it('processed_commands: pruning requires both policy enable AND an explicit opt-in', async () => {
    await seedLedger([
      // 905 > the 900-day floor by a margin: a row seeded at exactly `maxAgeDays`
      // compares equal to the cutoff and the strict `<` makes it non-eligible,
      // which is a millisecond-precision flake, not the behaviour under test.
      { id: 'cmd-ancient2', days: 905, tenant: TENANT_A },
      { id: 'cmd-tip', days: 10, tenant: TENANT_A },
    ])
    const enabledOnly = await previewAppendOnlyRetention(db, {
      tenantId: TENANT_A,
      tables: ['processed_commands'],
      config: { processed_commands: { enabled: true, maxAgeDays: 900, keepLatest: 1 } },
    })
    expect(head(enabledOnly).deleted).toBe(0)

    const optedIn = await previewAppendOnlyRetention(db, {
      tenantId: TENANT_A,
      tables: ['processed_commands'],
      allowLedgerPrune: true,
      config: { processed_commands: { enabled: true, maxAgeDays: 900, keepLatest: 1 } },
    })
    expect(head(optedIn).deleted).toBe(1)
    expect(head(optedIn).sampleDeletedIds).toEqual(['processed_commands:cmd-ancient2'])
    expect(head(optedIn).reason).toContain('REPLAY RISK ACCEPTED')
  })
})

describe('protected rows are never selected', () => {
  it('PROVES a ledger row inside the replay window survives any default run', async () => {
    // 100 days old: past the 30-day naive age policy this lane was warned about,
    // well inside the replay window (the admin offline queue has no age bound).
    await seedLedger([{ id: 'cmd-replayable', days: 100, tenant: TENANT_A }])
    await seedChangeLog([{ id: 'cl-1', days: 100, tenant: TENANT_A }])

    const results = await pruneAppendOnlyTables(db, { tenantId: TENANT_A })
    const ledger = results.find((r) => r.table === 'processed_commands')
    expect(ledger?.deleted).toBe(0)

    const survivors = await db
      .select({ id: processedCommands.id })
      .from(processedCommands)
      .where(eq(processedCommands.tenantScope, TENANT_A))
    expect(survivors.map((r) => r.id)).toContain('cmd-replayable')
  })

  it('pending ledger reservations are never age-pruned, even when opted in', async () => {
    await seedLedger([
      { id: 'cmd-pending', days: 905, tenant: TENANT_A, status: 'pending' },
      { id: 'cmd-terminal', days: 901, tenant: TENANT_A, status: 'success' },
      { id: 'cmd-tip', days: 5, tenant: TENANT_A, status: 'success' },
    ])
    await pruneAppendOnlyTables(db, {
      tenantId: TENANT_A,
      tables: ['processed_commands'],
      allowLedgerPrune: true,
      config: {
        processed_commands: { enabled: true, maxAgeDays: 900, keepLatest: 1 },
        audit_log: { maxAgeDays: 1 },
      },
    })
    const survivors = await db.select({ id: processedCommands.id }).from(processedCommands)
    // A pending reservation is never age-pruned: R6-D makes its presence
    // load-bearing for a concurrent replay.
    expect(survivors.map((r) => r.id)).toContain('cmd-pending')
    expect(survivors.map((r) => r.id)).toContain('cmd-tip')
    expect(survivors.map((r) => r.id)).not.toContain('cmd-terminal')
  })

  it('a ledger row whose audit children are still inside the audit window is kept', async () => {
    // audit_log CASCADEs from processed_commands (migration 0003): pruning this
    // parent would destroy a child the audit policy says to keep.
    await seedLedger([
      { id: 'cmd-parent', days: 905, tenant: TENANT_A },
      { id: 'cmd-loose', days: 910, tenant: TENANT_A },
      { id: 'cmd-tip', days: 1, tenant: TENANT_A },
    ])
    await seedAudit([{ id: 'a-fresh-child', days: 10, commandId: 'cmd-parent' }])

    const result = head(await pruneAppendOnlyTables(db, {
      tenantId: TENANT_A,
      tables: ['processed_commands'],
      allowLedgerPrune: true,
      config: {
        processed_commands: { enabled: true, maxAgeDays: 900, keepLatest: 1 },
        audit_log: { maxAgeDays: 365 },
      },
    }))
    expect(result.deleted).toBe(1)
    expect(result.protectedIds).toEqual(['processed_commands:cmd-parent'])
    const survivors = await db.select({ id: processedCommands.id }).from(processedCommands)
    expect(survivors.map((r) => r.id)).toContain('cmd-parent')
    expect(survivors.map((r) => r.id)).not.toContain('cmd-loose')
    // The audit child survived because its parent was never deleted.
    const children = await db.select({ id: auditLog.id }).from(auditLog)
    expect(children.map((r) => r.id)).toContain('a-fresh-child')
  })

  it('the latest schema snapshot is always kept (findLatestSnapshot must resolve)', async () => {
    await seedSnapshots([
      { id: 's1', version: 1, days: 900, tenant: TENANT_A },
      { id: 's2', version: 2, days: 900, tenant: TENANT_A },
      { id: 's3', version: 3, days: 900, tenant: TENANT_A },
    ])
    await pruneAppendOnlyTables(db, {
      tenantId: TENANT_A,
      tables: ['schema_snapshots'],
      config: { schema_snapshots: { maxAgeDays: 30, keepLatest: 1 } },
    })
    const rows = await db
      .select({ version: schemaSnapshots.schemaVersion })
      .from(schemaSnapshots)
      .orderBy(desc(schemaSnapshots.schemaVersion))
    expect(rows.map((r) => r.version)).toEqual([3])
  })

  it('the keep-N tip of change_log is protected even when every row is old', async () => {
    await seedChangeLog([
      { id: 'c1', days: 400, tenant: TENANT_A },
      { id: 'c2', days: 400, tenant: TENANT_A },
      { id: 'c3', days: 400, tenant: TENANT_A },
    ])
    await pruneAppendOnlyTables(db, {
      tenantId: TENANT_A,
      tables: ['change_log'],
      config: { change_log: { maxAgeDays: 90, keepLatest: 2 } },
    })
    const rows = await db.select({ sequence: changeLog.sequence }).from(changeLog)
    // Two newest rows survive: an offline client's cursor must not fall off the end.
    expect(rows.length).toBe(2)
  })

  it('prunes nothing and stays non-inconclusive when the tenant holds fewer rows than keepLatest', async () => {
    await seedChangeLog([{ id: 'only', days: 400, tenant: TENANT_A }])
    const result = head(await pruneAppendOnlyTables(db, {
      tenantId: TENANT_A,
      tables: ['change_log'],
      config: { change_log: { maxAgeDays: 90, keepLatest: 5000 } },
    }))
    expect(result.deleted).toBe(0)
    // The old reason text lumped this benign case together with a boundary READ FAILURE
    // ("...rows for this tenant, or the boundary could not be read — pruning nothing (fail
    // closed)"), so `toContain('fail closed')` was really asserting on the outage wording.
    // Stronger now: this case is named precisely AND carries no inconclusive flag, which is
    // exactly what distinguishes it from an outage (pinned in
    // append-only-retention.boundary.test.ts against a genuinely failing read).
    expect(result.reason).toContain('Fewer than keepLatest=5000')
    expect(result.boundaryUnresolved).toBeUndefined()
    expect((await db.select({ id: changeLog.id }).from(changeLog)).length).toBe(1)
  })
})

describe('tenant isolation', () => {
  it('a prune for tenant A cannot touch tenant B rows in any table', async () => {
    await seedChangeLog([
      { id: 'a-cl', days: 400, tenant: TENANT_A },
      { id: 'b-cl', days: 400, tenant: TENANT_B },
      { id: 'global-cl', days: 400, tenant: null },
    ])
    await seedLedger([
      { id: 'a-cmd', days: 900, tenant: TENANT_A },
      { id: 'b-cmd', days: 900, tenant: TENANT_B },
      // The only schema-legal way to get an audit row that NO tenant's prune owns.
      // `audit_log.commandId` is NOT NULL and FK-references processed_commands(id)
      // (commands.schema.ts:40-42), so a true orphan cannot be inserted at all — the
      // previous `commandId: 'cmd-never-existed'` seed only worked because the harness
      // silently skipped PRAGMA foreign_keys, i.e. it tested a state production cannot
      // reach. A global-scope parent (tenantScope NULL) is the real unattributable case.
      { id: 'global-cmd', days: 1, tenant: null },
    ])
    await seedAudit([
      { id: 'a-audit', days: 400, commandId: 'a-cmd' },
      { id: 'b-audit', days: 400, commandId: 'b-cmd' },
      { id: 'global-audit', days: 400, commandId: 'global-cmd' },
    ])
    await seedSnapshots([
      { id: 'a-s1', version: 1, days: 400, tenant: TENANT_A },
      { id: 'a-s2', version: 2, days: 1, tenant: TENANT_A },
      { id: 'b-s1', version: 1, days: 400, tenant: TENANT_B },
      { id: 'b-s2', version: 2, days: 1, tenant: TENANT_B },
    ])

    await pruneAppendOnlyTables(db, {
      tenantId: TENANT_A,
      allowLedgerPrune: true,
      config: {
        change_log: { maxAgeDays: 90, keepLatest: 1 },
        audit_log: { maxAgeDays: 90, keepLatest: 1 },
        processed_commands: { enabled: true, maxAgeDays: 900, keepLatest: 1 },
        schema_snapshots: { maxAgeDays: 90, keepLatest: 1 },
      },
    })

    // Tenant B untouched in every table.
    const bChange = await db
      .select({ id: changeLog.id })
      .from(changeLog)
      .where(eq(changeLog.tenantScope, TENANT_B))
    expect(bChange.map((r) => r.id)).toEqual(['b-cl'])
    const bLedger = await db
      .select({ id: processedCommands.id })
      .from(processedCommands)
      .where(eq(processedCommands.tenantScope, TENANT_B))
    expect(bLedger.map((r) => r.id)).toEqual(['b-cmd'])
    const bAudit = await db.select({ id: auditLog.id }).from(auditLog)
    expect(bAudit.map((r) => r.id)).toContain('b-audit')
    // An audit row whose parent command belongs to NO tenant must survive a tenant-A
    // prune even when it is past maxAgeDays: attribution, not age, gates deletion. A
    // pruner that deleted on age alone would destroy another scope's audit trail.
    expect(bAudit.map((r) => r.id)).toContain('global-audit')
    const bSnap = await db
      .select({ id: schemaSnapshots.id })
      .from(schemaSnapshots)
      .where(eq(schemaSnapshots.tenantId, TENANT_B))
    expect(bSnap.map((r) => r.id).sort()).toEqual(['b-s1', 'b-s2'])
    // The global (NULL scope) namespace is not a tenant either.
    const globalChange = await db
      .select({ id: changeLog.id })
      .from(changeLog)
      .where(and(eq(changeLog.id, 'global-cl')))
    expect(globalChange.length).toBe(1)

    // And tenant A's aged, unprotected rows really did go.
    const aSnap = await db
      .select({ id: schemaSnapshots.id })
      .from(schemaSnapshots)
      .where(eq(schemaSnapshots.tenantId, TENANT_A))
    expect(aSnap.map((r) => r.id)).toEqual(['a-s2'])
  })

  it('an empty tenant scope prunes nothing rather than pruning everything', async () => {
    await seedChangeLog([{ id: 'any', days: 900, tenant: 'whoever' }])
    await seedSnapshots([{ id: 'any-s', version: 1, days: 900, tenant: 'whoever' }])
    const results = await pruneAppendOnlyTables(db, { tenantId: '   ' })
    expect(results.every((r) => r.deleted === 0)).toBe(true)
    expect(results.every((r) => r.reason.includes('TENANT_REQUIRED'))).toBe(true)
    expect((await db.select({ id: changeLog.id }).from(changeLog)).length).toBe(1)
    expect((await db.select({ id: schemaSnapshots.id }).from(schemaSnapshots)).length).toBe(1)
  })
})

describe('batch bound (D1 statement limits)', () => {
  it('deletes in chunks of at most APPEND_ONLY_DELETE_BATCH_SIZE ids', async () => {
    const recorder = recordingHarness(harness)
    const scopedDb = createDb(recorder.d1)
    await seedChangeLog(
      Array.from({ length: 250 }, (_, i) => ({
        id: `bulk-${i}`,
        days: 400,
        tenant: TENANT_A,
      }))
    )
    // keepLatest=1 protects only the newest row; 249 become prunable.
    await pruneAppendOnlyTables(scopedDb, {
      tenantId: TENANT_A,
      tables: ['change_log'],
      config: { change_log: { maxAgeDays: 90, keepLatest: 1 } },
    })

    const deletes = recorder.log.filter((entry) => entry.sql.includes('delete from "change_log"'))
    expect(deletes.length).toBeGreaterThan(1)
    const idParams = deletes.map((d) => d.params.length)
    expect(Math.max(...idParams)).toBeLessThanOrEqual(APPEND_ONLY_DELETE_BATCH_SIZE + 3)
    const remaining = await db.select({ id: changeLog.id }).from(changeLog)
    expect(remaining.length).toBe(1)
  })

  it('clamps a caller-supplied batch size to the bound', async () => {
    const recorder = recordingHarness(harness)
    const scopedDb = createDb(recorder.d1)
    await seedChangeLog(
      Array.from({ length: 150 }, (_, i) => ({ id: `huge-${i}`, days: 400, tenant: TENANT_A }))
    )
    await pruneAppendOnlyTables(scopedDb, {
      tenantId: TENANT_A,
      tables: ['change_log'],
      rowsPerBatch: 100_000,
      config: { change_log: { maxAgeDays: 90, keepLatest: 1 } },
    })
    const deletes = recorder.log.filter((entry) => entry.sql.includes('delete from "change_log"'))
    expect(deletes.length).toBeGreaterThan(1)
    for (const d of deletes) expect(d.params.length).toBeLessThanOrEqual(APPEND_ONLY_DELETE_BATCH_SIZE + 3)
  })
})

describe('audit_log referential integrity is enforced on every SQLite backend', () => {
  // Pins the backend parity lane R6-X established: libsql already ran
  // PRAGMA foreign_keys = ON, bun:sqlite did not, and createBackend() picks between
  // them silently based on whether @libsql/client resolves — so one test file got two
  // different SQL semantics depending on install layout. That divergence is exactly
  // what let an orphan audit row be seeded here for months. audit_log.commandId is
  // NOT NULL and FK-references processed_commands(id) (commands.schema.ts:40-42), so
  // the insert must reject on BOTH backends. Each case forces its backend by name:
  // asserting only on the ambient pick would let a future dependency change quietly
  // narrow the check to one engine. @libsql/client is a declared dependency of
  // apps/api, so an unavailable forced backend is a real failure, not a red herring.
  const ORPHAN_INSERT = `insert into audit_log (id, commandId, entityType, entityId, action, timestamp)
     values ('fk-parity-probe', 'command-that-does-not-exist', 'entry', 'e1', 'create', '2026-01-01T00:00:00.000Z')`

  for (const kind of ['libsql', 'bun:sqlite'] as const) {
    it(`${kind} rejects an audit row whose commandId has no parent command`, async () => {
      const h = await createRealD1({ backend: kind })
      try {
        let rejection: string | null = null
        try {
          await h.execute(ORPHAN_INSERT)
        } catch (err) {
          rejection = err instanceof Error ? err.message : String(err)
        }
        expect(rejection, `${kind}: orphan audit row was accepted — FKs are not enforced`).toContain(
          'FOREIGN KEY constraint failed'
        )
        const rows = await h.execute('select id from audit_log where id = ?', ['fk-parity-probe'])
        expect(rows.rows.length).toBe(0)
      } finally {
        h.close()
      }
    })
  }
})
