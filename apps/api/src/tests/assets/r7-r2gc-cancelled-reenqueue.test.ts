/**
 * ROUND 7 / DEFECT 2 — a `cancelled` ledger row silently swallows every later
 * legitimate delete intent for that object key (permanent R2 leak).
 *
 * Pre-fix lifecycle:
 *  - `cancelKeys` (r2-gc.repository.ts:383-399) flips `pending -> cancelled` and
 *    clears `nextAttemptAt`, and `claimPending` (:219-293) only ever selects
 *    `status = 'pending'` — so a cancelled row is invisible to every sweeper.
 *  - `enqueueChunk` (:502-545) inserted with
 *    `onConflictDoNothing({ target: [tenantId, objectKey] })`, and UNIQUE
 *    (tenant_id, object_key) is the dedup unit (0036).
 *  - Therefore: key K is retired as `cancelled` (hardDelete compensation for a
 *    failed/partial commit, or the sweep's live-row guard), the asset row is
 *    later hard-deleted for real, the new intent collides with the tombstone and
 *    is dropped with no error. Nothing ever calls `r2.list`, so K leaks in R2
 *    forever while the ledger asserts it was handled. Keys past
 *    `ASSET_GC_DIRECT_DELETE_BUDGET` (assets.service.ts:738-739) have no other
 *    path at all.
 *
 * Required shape: a re-enqueue RESUMES a cancelled row, while
 *  - the existing dedupe for a key that is ALREADY pending survives (a duplicate
 *    intent must not reset another caller's retry budget), and
 *  - it must not steal a live lease. That is automatic once the resume is fenced
 *    on `status = 'cancelled'`: `claimPending` leases a row by writing the token
 *    into `next_attempt_at` while leaving `status = 'pending'`, so any row under
 *    an active lease is excluded by the fence itself. `sent` / `abandoned` stay
 *    terminal (a 'sent' row means the object is gone and will be pruned; an
 *    'abandoned' row is the durable owed-work evidence).
 *
 * Tests 3, 4, 6 are preservation guards: they are green before the change and
 * must stay green after it. Tests 1, 2, 5, 7 pin the new behaviour and are red
 * against the fail-silent `onConflictDoNothing`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { assets } from '@/database/schema/assets.schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import * as r2GcModule from '../../assets/r2-gc.repository'
import { r2GcRepository, sweepR2GcOutbox } from '../../assets/r2-gc.repository'

const ENQUEUE_CHUNK =
  (r2GcModule as unknown as { R2_GC_ENQUEUE_CHUNK_SIZE?: number }).R2_GC_ENQUEUE_CHUNK_SIZE ?? 12

const T1 = 'tenant-acme'
const T2 = 'tenant-other'
const KEY = 'tenants/acme/assets/a1/original/photo.jpg'
const VARIANT_KEY = 'tenants/acme/assets/a1/variants/thumb.webp'

let harness: RealD1Harness
let db: Database

type LedgerRow = {
  id: string
  tenant_id: string
  object_key: string
  status: string
  attempts: number
  next_attempt_at: string | null
}

async function ledger(tenantId?: string): Promise<LedgerRow[]> {
  const where = tenantId ? 'WHERE tenant_id = ?' : ''
  const args = tenantId ? [tenantId] : []
  const r = await harness.execute(
    `SELECT id, tenant_id, object_key, status, attempts, next_attempt_at FROM r2_gc_outbox ${where} ORDER BY tenant_id, object_key`,
    args
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    tenant_id: String(row[1]),
    object_key: String(row[2]),
    status: String(row[3]),
    attempts: Number(row[4]),
    next_attempt_at: row[5] == null ? null : String(row[5]),
  }))
}

async function seedAsset(opts: { id: string; originalKey: string; tenantId?: string }): Promise<void> {
  const ts = new Date().toISOString()
  await db.insert(assets).values({
    id: opts.id,
    tenantId: opts.tenantId ?? T1,
    filename: `${opts.id}.jpg`,
    mimeType: 'image/jpeg',
    size: 128,
    originalKey: opts.originalKey,
    deletedAt: null,
    createdAt: ts,
    updatedAt: ts,
  })
}

function recordingR2() {
  const deleted: string[] = []
  return {
    deleted,
    delete: vi.fn(async (key: string) => {
      deleted.push(key)
    }),
  }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

describe('1 — a cancelled intent is resumed, not swallowed', () => {
  it('re-enqueueing a cancelled key puts the row back to pending with a clean budget', async () => {
    expect(await r2GcRepository.enqueueKeys(db, T1, [KEY])).toBe(true)
    expect(await r2GcRepository.cancelKeys(db, T1, [KEY])).toBe(1)
    expect((await ledger())[0]?.status).toBe('cancelled')

    // A later, legitimate hardDelete of the same object key.
    expect(await r2GcRepository.enqueueKeys(db, T1, [KEY])).toBe(true)

    const [row] = await ledger()
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(0)
    expect(row?.next_attempt_at).toBeNull()
  })

  it('the resumed object is actually deleted by the next sweep (no permanent leak)', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.cancelKeys(db, T1, [KEY])

    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const r2 = recordingR2()
    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(r2.delete).toHaveBeenCalledTimes(1)
    expect(r2.delete).toHaveBeenCalledWith(KEY)
    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect((await ledger())[0]?.status).toBe('sent')
  })

  it('a row retired twice in a row still ends up deleted (cancelled is not a tombstone)', async () => {
    // Round trip: live asset -> guard cancels -> asset really deleted -> intent
    // resumes -> guard would cancel again if the row were still live.
    await seedAsset({ id: 'a1', originalKey: KEY })
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const r2 = recordingR2()

    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })
    expect((await ledger())[0]?.status).toBe('cancelled')

    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    expect((await ledger())[0]?.status).toBe('pending')

    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })
    expect(r2.delete).not.toHaveBeenCalled()
    expect((await ledger())[0]?.status).toBe('cancelled')

    // Now the asset row is really gone: the queued intent must finish the job.
    await harness.execute('DELETE FROM assets WHERE id = ?', ['a1'])
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })
    expect(r2.deleted).toEqual([KEY])
    expect((await ledger())[0]?.status).toBe('sent')
  })

  it('a chunked re-enqueue resumes the cancelled rows and still inserts the new ones', async () => {
    const keys = Array.from({ length: ENQUEUE_CHUNK + 2 }, (_, i) => `${KEY}-${i}`)
    await r2GcRepository.enqueueKeys(db, T1, keys)
    expect(await ledger()).toHaveLength(keys.length)
    expect(await r2GcRepository.cancelKeys(db, T1, [keys[0]!, keys[1]!])).toBe(2)

    expect(await r2GcRepository.enqueueKeys(db, T1, keys)).toBe(true)

    const after = await ledger()
    expect(after).toHaveLength(keys.length)
    expect(after.filter((row) => row.status === 'cancelled')).toHaveLength(0)
    expect(after.every((row) => row.status === 'pending')).toBe(true)
  })
})

describe('2 — the existing dedupe and the lease fence still hold', () => {
  it('a duplicate intent for an already-pending row does not reset attempts or the backoff', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.markFailedByKey(db, KEY, T1)
    const backedOff = (await ledger())[0]!
    expect(backedOff.status).toBe('pending')
    expect(backedOff.attempts).toBe(1)
    expect(backedOff.next_attempt_at).not.toBeNull()

    expect(await r2GcRepository.enqueueKeys(db, T1, [KEY])).toBe(true)

    const after = (await ledger())[0]!
    expect(after.status).toBe('pending')
    expect(after.attempts).toBe(1)
    expect(after.next_attempt_at).toBe(backedOff.next_attempt_at)
    expect(await ledger()).toHaveLength(1)
  })

  it('a re-enqueue cannot steal a live lease: the claimed row keeps its token', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const claimed = await r2GcRepository.claimPending(db, 10, T1)
    expect(claimed).toHaveLength(1)
    const token = claimed[0]!.nextAttemptAt
    expect(typeof token).toBe('string')

    // Concurrent duplicate intent while the lease is held.
    expect(await r2GcRepository.enqueueKeys(db, T1, [KEY])).toBe(true)

    const after = (await ledger())[0]!
    expect(after.status).toBe('pending')
    expect(after.next_attempt_at).toBe(token)
    expect(after.attempts).toBe(0)

    // The rightful holder can still finalise the row with its own token.
    await r2GcRepository.markSentByKey(db, KEY, T1, token)
    expect((await ledger())[0]?.status).toBe('sent')
  })

  it('terminal states are not resurrected: sent stays sent, abandoned stays abandoned', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.markSentByKey(db, KEY, T1)
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const sent = (await ledger())[0]!
    expect(sent.status).toBe('sent')
    expect(sent.attempts).toBe(1)

    await r2GcRepository.enqueueKeys(db, T1, [VARIANT_KEY])
    for (let i = 0; i < 5; i++) await r2GcRepository.markFailedByKey(db, VARIANT_KEY, T1)
    expect((await ledger(T1)).find((r) => r.object_key === VARIANT_KEY)?.status).toBe('abandoned')
    await r2GcRepository.enqueueKeys(db, T1, [VARIANT_KEY])
    const abandoned = (await ledger(T1)).find((r) => r.object_key === VARIANT_KEY)!
    expect(abandoned.status).toBe('abandoned')
    expect(abandoned.attempts).toBe(5)
  })

  it('the resume is tenant-predicated: T1 re-enqueueing a key never revives T2 tombstone', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.enqueueKeys(db, T2, [KEY])
    expect(await ledger()).toHaveLength(2)
    expect(await r2GcRepository.cancelKeys(db, T1, [KEY])).toBe(1)
    expect(await r2GcRepository.cancelKeys(db, T2, [KEY])).toBe(1)

    // T1's later intent resumes ONLY its own row.
    expect(await r2GcRepository.enqueueKeys(db, T1, [KEY])).toBe(true)
    const after = await ledger()
    expect(after.find((row) => row.tenant_id === T1)?.status).toBe('pending')
    expect(after.find((row) => row.tenant_id === T2)?.status).toBe('cancelled')
    expect(after).toHaveLength(2)
  })

  it('an aged cancelled row resumes without being prunable in between', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    await r2GcRepository.cancelKeys(db, T1, [KEY])
    const [row] = await ledger()
    await harness.execute('UPDATE r2_gc_outbox SET created_at = ? WHERE id = ?', [
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      row!.id,
    ])

    // Pruning only ever removes 'sent' rows, so the cancelled row is still there
    // to be resumed.
    expect(await r2GcRepository.pruneTerminalRows(db, { tenantId: T1 })).toBe(0)
    expect(await r2GcRepository.enqueueKeys(db, T1, [KEY])).toBe(true)
    expect((await ledger())[0]?.status).toBe('pending')
  })
})
