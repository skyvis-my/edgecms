/**
 * r3b-vector-teardown / D2 — the `r2_gc_outbox` ledger has no terminal
 * lifecycle.
 *
 * LIVE gaps in apps/api/src/assets/r2-gc.repository.ts:
 *  - :127-129  `markSentByKey` flips status to 'sent' and nothing ever
 *              DELETEs a row (grep: no `db.delete(r2GcOutbox)` anywhere in
 *              src/, and no `r2_gc_outbox` DELETE in drizzle/migrations).
 *              The table only grows.
 *  - :132-134  `attempts` is incremented (:155) but never READ, so
 *              `markFailedByKey` re-queues a key that can never succeed
 *              (e.g. an R2 object already removed out-of-band, or a key the
 *              bucket rejects) with a +5min backoff, forever. Every sweep
 *              re-pays a claim + a doomed r2.delete + an UPDATE.
 *
 * Fix shape (within the existing schema — no migration touched; `status` is a
 * plain TEXT column with no CHECK, verified against
 * drizzle/migrations/0030_r2_gc_outbox.sql:2-9 and the 0036 rebuild at :47-55):
 *  - terminal statuses: 'sent' (succeeded) and 'abandoned' (ceiling hit),
 *    with `R2_GC_MAX_ATTEMPTS` honored inside markFailedByKey so EVERY caller
 *    (sweep and assets.service hardDelete) gets the ceiling without an edit.
 *  - `pruneTerminalRows` deletes aged terminal rows, and the sweep calls it
 *    BEFORE claiming so an idle tenant still drains its ledger.
 *  - Pruning is age-gated on purpose: `sent` is terminal the moment it is
 *    written, but rows must stay auditable, and
 *    src/assets/r2-gc.repository.tenant-scope.test.ts:143/:193 pins the
 *    just-marked row's presence in the same tick — that file is not mine.
 *
 * The API surface is reached through the module namespace so this file loads
 * against the pre-fix code and fails on OBSERVABLE behavior, not on import.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import * as r2GcModule from '../../assets/r2-gc.repository'
import { r2GcRepository, sweepR2GcOutbox } from '../../assets/r2-gc.repository'

/** Attempt ceiling this change publishes; asserted against the export below. */
const CEILING = 5

type Pruneable = {
  pruneTerminalRows?: (
    db: Database,
    opts?: { tenantId?: string; olderThanMs?: number; now?: number; limit?: number }
  ) => Promise<number>
}
const exportedCeiling = (r2GcModule as unknown as { R2_GC_MAX_ATTEMPTS?: number })
  .R2_GC_MAX_ATTEMPTS
const prune = (db: Database, opts?: Parameters<NonNullable<Pruneable['pruneTerminalRows']>>[1]) => {
  const method = (r2GcRepository as unknown as Pruneable).pruneTerminalRows
  if (typeof method !== 'function') {
    throw new TypeError('r2GcRepository.pruneTerminalRows does not exist — terminal rows are never deleted')
  }
  return method.call(r2GcRepository, db, opts)
}

const T1 = 'tenant-acme'
const T2 = 'tenant-other'
const KEY = 'tenants/acme/assets/a1/original/photo.jpg'
/** Past any reasonable retention window, so the age gate is not what protects a row. */
const AGED_MS = 30 * 60 * 60 * 1000

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

type LedgerRow = {
  id: string
  status: string
  attempts: number
  next_attempt_at: string | null
}

async function ledger(tenantId?: string): Promise<LedgerRow[]> {
  const where = tenantId ? 'WHERE tenant_id = ?' : ''
  const args = tenantId ? [tenantId] : []
  const r = await harness.execute(
    `SELECT id, status, attempts, next_attempt_at FROM r2_gc_outbox ${where} ORDER BY tenant_id`,
    args
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    status: String(row[1]),
    attempts: Number(row[2]),
    next_attempt_at: row[3] == null ? null : String(row[3]),
  }))
}

/** Age a row's created_at, as real time would. */
async function backdate(rowId: string, ms: number): Promise<void> {
  await harness.execute('UPDATE r2_gc_outbox SET created_at = ? WHERE id = ?', [
    new Date(Date.now() - ms).toISOString(),
    rowId,
  ])
}

/** Make a row's backoff due, as real time would between sweeps. */
async function makeDue(rowId: string): Promise<void> {
  await harness.execute('UPDATE r2_gc_outbox SET next_attempt_at = ? WHERE id = ?', [
    new Date(Date.now() - 1000).toISOString(),
    rowId,
  ])
}

async function failUntilTerminal(key = KEY, tenant = T1): Promise<void> {
  for (let i = 0; i < CEILING; i++) {
    await r2GcRepository.markFailedByKey(db, key, tenant)
  }
}

const failingR2 = () => ({
  delete: vi.fn(async () => {
    throw new Error('R2 object not retrievable')
  }),
})
const okR2 = () => ({ delete: vi.fn(async () => undefined) })

describe('r2_gc_outbox attempt ceiling (D2b)', () => {
  it('publishes the ceiling instead of leaving it a magic number callers must guess', () => {
    expect(exportedCeiling).toBe(CEILING)
  })

  it('leaves a failing key pending with backoff BELOW the ceiling', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])

    await r2GcRepository.markFailedByKey(db, KEY, T1)

    const [row] = await ledger(T1)
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(1)
    expect(row?.next_attempt_at).not.toBeNull()
  })

  it('flips a permanently failing key to a terminal abandoned state AT the ceiling', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])

    await failUntilTerminal()

    const [row] = await ledger(T1)
    expect(row?.status).toBe('abandoned')
    expect(row?.attempts).toBe(CEILING)
    // A terminal row must not keep a due timestamp alive: nothing may claim it.
    expect(row?.next_attempt_at).toBeNull()
  })

  it('never re-claims an abandoned key (the infinite-retry loop is broken)', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    for (let i = 0; i < CEILING; i++) {
      await r2GcRepository.markFailedByKey(db, KEY, T1)
      await makeDue((await ledger(T1))[0]!.id)
    }

    expect(await r2GcRepository.claimPending(db, 10, T1)).toHaveLength(0)
  })

  it('stops paying r2.delete calls across repeated sweeps once the ceiling is hit', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const r2 = failingR2()

    for (let sweep = 0; sweep < CEILING + 3; sweep++) {
      await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })
      const [row] = await ledger(T1)
      if (row) await makeDue(row.id)
    }

    // One doomed delete per allowed attempt, then silence — not one per sweep.
    expect(r2.delete.mock.calls.length).toBe(CEILING)
    expect((await ledger(T1))[0]?.status).toBe('abandoned')
  })
})

describe('r2_gc_outbox terminal-row pruning (D2a)', () => {
  it('prunes a sent row once it is past the retention window', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.markSentByKey(db, KEY, T1)
    const [row] = await ledger(T1)
    expect(row?.status).toBe('sent')
    await backdate(row!.id, AGED_MS)

    expect(await prune(db)).toBe(1)
    expect(await ledger(T1)).toHaveLength(0)
  })

  it('runs pruning as part of the sweep, so an idle backlog drains without a new caller', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.markSentByKey(db, KEY, T1)
    await backdate((await ledger(T1))[0]!.id, AGED_MS)

    // Nothing pending: the sweep must still reclaim the aged terminal row.
    const result = await sweepR2GcOutbox(
      db,
      okR2() as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(result).toEqual({ deleted: 0, failed: 0 })
    expect(await ledger(T1)).toHaveLength(0)
  })

  it('keeps terminal rows inside the retention window (audit trail)', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])

    const result = await sweepR2GcOutbox(
      db,
      okR2() as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect((await ledger(T1))[0]?.status).toBe('sent')
  })

  it('NEVER prunes a pending row, however old (a queued delete is not history)', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await backdate((await ledger(T1))[0]!.id, 400 * 24 * 60 * 60 * 1000)

    expect(await prune(db)).toBe(0)
    expect((await ledger(T1))[0]?.status).toBe('pending')
    expect(await r2GcRepository.claimPending(db, 10, T1)).toHaveLength(1)
  })

  // An `abandoned` row is not history, it is a debt record: it is the only place
  // the un-deleted R2 key still exists, and nothing in src/ ever calls r2.list,
  // so pruning it makes the object permanently unreclaimable while still billed.
  // Only `sent` rows (work proven finished) are reclaimable.
  it('keeps abandoned rows as the leak ledger and prunes only proven-sent rows', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await failUntilTerminal()
    const [row] = await ledger(T1)
    expect(row?.status).toBe('abandoned')
    await backdate(row!.id, AGED_MS)

    expect(await prune(db)).toBe(0)
    const survivors = await ledger(T1)
    expect(survivors).toHaveLength(1)
    expect(survivors[0]?.status).toBe('abandoned')

    await r2GcRepository.markSentByKey(db, KEY, T1)
    await backdate((await ledger(T1))[0]!.id, AGED_MS)
    expect(await prune(db)).toBe(1)
    expect(await ledger(T1)).toHaveLength(0)
  })

  it('pruning is tenant-scoped: one tenant backlog never clears another', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.enqueueKeys(db, T2, [KEY])
    // Both rows must be TERMINAL first: pruning only reclaims history, and an
    // un-terminated pair would prove nothing about the tenant predicate.
    await r2GcRepository.markSentByKey(db, KEY, T1)
    await r2GcRepository.markSentByKey(db, KEY, T2)
    for (const row of await ledger()) {
      await backdate(row.id, AGED_MS)
    }

    expect(await prune(db, { tenantId: T1 })).toBe(1)
    expect(await ledger(T1)).toHaveLength(0)
    expect(await ledger(T2)).toHaveLength(1)
  })

  it('degrades to a no-op on drivers without delete (no throw into the sweep)', async () => {
    const dbWithoutDelete = { select: vi.fn() } as unknown as Database
    expect(await prune(dbWithoutDelete)).toBe(0)
  })
})
