/**
 * Round-8 lane π (Defect 2, third site): `r2GcRepository.pruneTerminalRows`
 * converted an error into a successful-looking zero.
 *
 * The lane before reported it as "the same class":
 * `r2GcRepository.pruneTerminalRows` (r2-gc.repository.ts ~:506-512) catches and
 * `return 0`. Here that is a lower blast radius TODAY — its only production
 * caller is `sweepR2GcOutbox` (r2-gc.repository.ts:898), which deliberately
 * discards the count ("prune counts are logged, not surfaced"), so no convergence
 * is gated on it. But the swallow is still indistinguishable from "nothing to
 * prune", and the same class must not survive into a future drain loop.
 *
 * NOTE on the brief's attribution: the caller is `r2-gc.repository.ts:898`
 * inside `sweepR2GcOutbox`, NOT `assets.service.ts:898` (that line is the
 * `asset_gc_deferred_to_outbox` warn). `assets.service.ts:999` awaits
 * `sweepR2GcOutbox` and `assets.controller.ts:575` (POST /gc) awaits
 * `gcSoftDeleted` with no local handler, so an UNCONTAINED throw would escape a
 * background housekeeping prune into a user-facing 500 AND skip the owed R2
 * deletes the same function is meant to perform. Therefore: the repository now
 * THROWS the tagged error (contract), and `sweepR2GcOutbox` CONTAINS it at the
 * boundary (catch tagged → log → continue). Test 4 pins the containment, and the
 * request-path test pins that POST /gc behaviour does not change.
 *
 * Harness idiom copied from src/tests/webhooks/prune-inconclusive.test.ts: real
 * D1 with migrations applied + a DELETE-poisoned wrapper. No chain mocks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { isRetentionPruneError } from '@/webhooks/outbox.repository'
import { r2GcRepository, sweepR2GcOutbox } from '../../assets/r2-gc.repository'
import { assetsService } from '../../assets/assets.service'

const T1 = 'tenant-acme'
const KEY_SENT = 'tenants/acme/assets/a1/original/aged.jpg'
const KEY_PENDING = 'tenants/acme/assets/a2/original/due.jpg'
/** Past the terminal-row retention window, so age is not what protects a row. */
const AGED_MS = 30 * 60 * 60 * 1000

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

/** Same shape as the sibling prune-inconclusive harness: only DELETEs fail. */
function poisoningDb(inner: D1Database, tables: string[]): D1Database {
  const poisonStatement = {
    bind: () => poisonStatement,
    all: async () => {
      throw new Error('simulated D1 outage')
    },
    run: async () => {
      throw new Error('simulated D1 outage')
    },
    first: async () => {
      throw new Error('simulated D1 outage')
    },
    raw: async () => {
      throw new Error('simulated D1 outage')
    },
  }
  return {
    prepare(sql: string) {
      const lower = sql.toLowerCase()
      if (tables.some((t) => lower.includes(`delete from "${t}"`))) return poisonStatement
      return inner.prepare(sql)
    },
    batch: (statements: unknown[]) => inner.batch(statements as never),
    exec: (sql: string) => inner.exec(sql),
    dump: () => inner.dump(),
  } as unknown as D1Database
}

type LedgerRow = {
  id: string
  object_key: string
  status: string
  created_at: string
}

async function ledger(tenantId?: string): Promise<LedgerRow[]> {
  const where = tenantId ? 'WHERE tenant_id = ?' : ''
  const r = await harness.execute(
    `SELECT id, object_key, status, created_at FROM r2_gc_outbox ${where} ORDER BY object_key`,
    tenantId ? [tenantId] : []
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    object_key: String(row[1]),
    status: String(row[2]),
    created_at: String(row[3]),
  }))
}

async function backdate(rowId: string, ms: number): Promise<void> {
  await harness.execute('UPDATE r2_gc_outbox SET created_at = ? WHERE id = ?', [
    new Date(Date.now() - ms).toISOString(),
    rowId,
  ])
}

/** One terminal 'sent' row aged past the retention window: a real prune target. */
async function seedAgedSentRow(key = KEY_SENT): Promise<void> {
  await r2GcRepository.enqueueKeys(db, T1, [key])
  await r2GcRepository.markSentByKey(db, key, T1)
  const [row] = await ledger(T1)
  await backdate(row!.id, AGED_MS)
}

const okR2 = () => ({ delete: vi.fn(async () => undefined) })

let logLines: string[] = []
const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info }
beforeEach(() => {
  logLines = []
  const capture = (...args: unknown[]) => {
    logLines.push(args.map((a) => String(a)).join(' '))
  }
  console.log = capture
  console.info = capture
  console.warn = capture
  console.error = capture
})
afterEach(() => {
  console.log = orig.log
  console.info = orig.info
  console.warn = orig.warn
  console.error = orig.error
})
const lineHas = (...needles: string[]) =>
  logLines.some((l) => needles.every((n) => l.includes(n)))

describe('pruneTerminalRows error contract (repository level, real D1)', () => {
  it('rejects with a tagged inconclusive error instead of resolving 0', async () => {
    await seedAgedSentRow()
    const flaky = createDb(poisoningDb(harness.db, ['r2_gc_outbox']))

    const outcome: { ok?: unknown; err?: unknown } = await r2GcRepository
      .pruneTerminalRows(flaky, { tenantId: T1 })
      .then((value) => ({ ok: value as unknown }))
      .catch((err: unknown) => ({ err }))

    expect(outcome.err).toBeInstanceOf(Error)
    expect(isRetentionPruneError(outcome.err)).toBe(true)
    // The row survives — the failure is inconclusive, not "nothing left to prune".
    expect(await ledger(T1)).toHaveLength(1)
  })

  it('still returns a numeric 0 (not an error) when there is genuinely nothing to prune', async () => {
    expect(await r2GcRepository.pruneTerminalRows(db, { tenantId: T1 })).toBe(0)
  })

  it('a genuine prune still deletes the aged terminal row and reports the count', async () => {
    await seedAgedSentRow()
    expect(await r2GcRepository.pruneTerminalRows(db, { tenantId: T1 })).toBe(1)
    expect(await ledger(T1)).toHaveLength(0)
  })

  it('a driver without delete still degrades to 0 without throwing', async () => {
    const dbWithoutDelete = { select: vi.fn() } as unknown as Database
    expect(await r2GcRepository.pruneTerminalRows(dbWithoutDelete)).toBe(0)
  })
})

describe('sweepR2GcOutbox contains the tagged prune error at its own boundary', () => {
  it('still performs the owed R2 deletes, logs the inconclusive prune, and never throws', async () => {
    await seedAgedSentRow()
    await r2GcRepository.enqueueKeys(db, T1, [KEY_PENDING])
    const flaky = createDb(poisoningDb(harness.db, ['r2_gc_outbox']))
    const r2 = okR2()

    const outcome: { ok?: unknown; err?: unknown } = await sweepR2GcOutbox(
      flaky,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )
      .then((value) => ({ ok: value }))
      .catch((err: unknown) => ({ err }))

    // Contained, not propagated: the sweep keeps its documented "never throws"
    // contract, because a housekeeping prune must not abort owed deletes.
    expect(outcome.err).toBeUndefined()
    expect(outcome.ok).toEqual({ deleted: 1, failed: 0 })
    // The prune genuinely did not run, and that is now OBSERVABLE at the boundary.
    expect(lineHas('r2_gc_prune_inconclusive')).toBe(true)
    const remaining = await ledger(T1)
    expect(remaining.find((row) => row.object_key === KEY_SENT)?.status).toBe('sent')
  })

  it('a healthy sweep still prunes the aged row inside the same pass', async () => {
    await seedAgedSentRow()
    const result = await sweepR2GcOutbox(db, okR2() as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })
    expect(result).toEqual({ deleted: 0, failed: 0 })
    expect(await ledger(T1)).toHaveLength(0)
    expect(lineHas('r2_gc_prune_inconclusive')).toBe(false)
  })
})

describe('asset GC request path keeps its shape under a prune outage', () => {
  /** A soft-deleted asset aged past the GC cutoff, as gcSoftDeleted selects it. */
  async function seedGcTarget(assetId: string): Promise<void> {
    // gcSoftDeleted defaults to a 30-DAY cutoff (assets.service.ts:966), so this
    // must be aged well past that; AGED_MS (30h) only clears the 24h ledger gate.
    const olderThanGcCutoffMs = 40 * 24 * 60 * 60 * 1000
    const deletedAt = new Date(Date.now() - olderThanGcCutoffMs).toISOString()
    const created = new Date(Date.now() - olderThanGcCutoffMs - 60_000).toISOString()
    await harness.execute(
      `INSERT INTO assets (id, tenant_id, filename, mime_type, size, original_key, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        assetId,
        T1,
        'aged.jpg',
        'image/jpeg',
        1024,
        `tenants/acme/assets/${assetId}/original/aged.jpg`,
        created,
        deletedAt,
        deletedAt,
      ]
    )
  }

  it('gcSoftDeleted resolves instead of throwing when the prune cannot run', async () => {
    await seedGcTarget('a-gc-outage')
    const flaky = createDb(poisoningDb(harness.db, ['r2_gc_outbox']))

    const outcome: { ok?: unknown; err?: unknown } = await assetsService
      .gcSoftDeleted(flaky, okR2() as unknown as R2Bucket, { olderThanDays: 30, tenantId: T1 })
      .then((value) => ({ ok: value }))
      .catch((err: unknown) => ({ err }))

    // No 500: the background prune is invisible to the caller's result shape.
    expect(outcome.err).toBeUndefined()
    expect((outcome.ok as { deletedIds: string[] }).deletedIds).toEqual(['a-gc-outage'])
  })
})
