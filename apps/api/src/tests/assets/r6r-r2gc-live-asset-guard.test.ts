/**
 * ROUND 6 / LANE R6-R — the R2 GC sweep must never delete a live object.
 *
 * Three defects, all proven against the REAL SQLite D1 harness (migrations
 * applied from drizzle/migrations, so `status` is whatever the DDL actually
 * allows and RETURNING/lease semantics are genuine):
 *
 *  D1 (data loss)  `sweepR2GcOutbox` called `r2.delete(row.objectKey)`
 *                  unconditionally. A pending outbox row whose key still
 *                  belongs to an asset with deleted_at IS NULL is not garbage:
 *                  it is reachable content. It gets there through the
 *                  producer-side crash window in assets.service.hardDelete
 *                  (intent committed, row delete aborted), through a manual
 *                  enqueue, or through any future path that writes the ledger.
 *                  Nothing else in src/ ever calls r2.list, so once the object
 *                  is gone the asset row is a dangling pointer and the bytes
 *                  are unrecoverable.
 *
 *  D2 (no lease)   `claimPending` was a plain ordered SELECT: no state
 *                  transition, no token. The cron sweep (main.ts asset_gc,
 *                  tenantId undefined) and POST /gc (tenant-scoped) both run
 *                  it, so two overlapping sweeps claimed the SAME rows and
 *                  each real failure incremented `attempts` twice — pushing a
 *                  key terminally to 'abandoned' without R2_GC_MAX_ATTEMPTS
 *                  actual failures. 'abandoned' is the only durable record of
 *                  a leaked key, so a spurious one destroys the audit trail.
 *
 *  D3 (producer)   In hardDelete, `enqueueKeys` runs BEFORE `deleteByIds`
 *                  (correct, pinned by r4f3-harddelete-bounds.test.ts), but
 *                  the delete had no compensation: when it threw, the ledger
 *                  kept pending intents for rows that were still live — which
 *                  is exactly what feeds D1 above.
 *
 * Tests assert observable behaviour only: r2.delete call args, ledger row
 * state, and the structured log line the logger emits on console.warn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { assetVariants, assets } from '@/database/schema/assets.schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import {
  R2_GC_MAX_ATTEMPTS,
  r2GcRepository,
  sweepR2GcOutbox,
} from '../../assets/r2-gc.repository'

const T1 = 'tenant-acme'
const LIVE_KEY = 'tenants/acme/assets/live-a1/original/photo.jpg'
const LIVE_VARIANT_KEY = 'tenants/acme/assets/live-a1/variants/thumb.webp'
const SOFT_KEY = 'tenants/acme/assets/soft-a2/original/photo.jpg'
const ORPHAN_KEY = 'tenants/acme/assets/gone-a3/original/photo.jpg'
const OTHER_TENANT_KEY = 'tenants/other/assets/live-a9/original/photo.jpg'

let harness: RealD1Harness
let db: Database
const logSpy = {
  warn: [] as Array<[string]>,
  error: [] as Array<[string]>,
  info: [] as Array<[string]>,
}
let restoreLog: (() => void) | undefined

/** Structured log lines the logger writes per level (logger.ts:109-112). */
function events(stream: 'warn' | 'error', name: string) {
  return collect(name).filter((e) => e.message === name && e.level === stream)
}

/** Any structured line on any stream, keyed by message name. */
function collect(name: string): Array<{ message?: string; level?: string; [k: string]: unknown }> {
  const out: Array<{ message?: string; level?: string; [k: string]: unknown }> = []
  for (const call of [...logSpy.warn, ...logSpy.error, ...logSpy.info]) {
    try {
      const parsed = JSON.parse(String(call[0])) as { message?: string; level?: string }
      if (parsed.message === name) out.push(parsed)
    } catch {
      // non-JSON console noise is not our event
    }
  }
  return out
}

async function ledger(): Promise<
  Array<{ id: string; tenant_id: string; object_key: string; status: string; attempts: number }>
> {
  const r = await harness.execute(
    'SELECT id, tenant_id, object_key, status, attempts FROM r2_gc_outbox ORDER BY tenant_id, object_key'
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    tenant_id: String(row[1]),
    object_key: String(row[2]),
    status: String(row[3]),
    attempts: Number(row[4]),
  }))
}

/** Make a row due again (defeat the backoff) the way wall-clock time would. */
async function makeDue(rowId: string): Promise<void> {
  await harness.execute('UPDATE r2_gc_outbox SET next_attempt_at = ? WHERE id = ?', [
    new Date(Date.now() - 60_000).toISOString(),
    rowId,
  ])
}

async function seedAsset(opts: {
  id: string
  tenantId?: string
  originalKey: string
  deletedAt?: string | null
  variants?: Array<{ id: string; objectKey: string }>
}): Promise<void> {
  const ts = new Date().toISOString()
  await db.insert(assets).values({
    id: opts.id,
    tenantId: opts.tenantId ?? T1,
    filename: `${opts.id}.jpg`,
    mimeType: 'image/jpeg',
    size: 128,
    originalKey: opts.originalKey,
    deletedAt: opts.deletedAt ?? null,
    createdAt: ts,
    updatedAt: ts,
  })
  if (opts.variants?.length) {
    await db.insert(assetVariants).values(
      opts.variants.map((variant) => ({
        id: variant.id,
        assetId: opts.id,
        variant: 'thumbnail',
        format: 'webp',
        objectKey: variant.objectKey,
        createdAt: ts,
      }))
    )
  }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  logSpy.warn.length = 0
  logSpy.error.length = 0
  logSpy.info.length = 0
  const w = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    logSpy.warn.push([String(a[0])])
  })
  const e = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    logSpy.error.push([String(a[0])])
  })
  const i = vi.spyOn(console, 'info').mockImplementation((...a: unknown[]) => {
    logSpy.info.push([String(a[0])])
  })
  restoreLog = () => {
    w.mockRestore()
    e.mockRestore()
    i.mockRestore()
  }
})

afterEach(() => {
  restoreLog?.()
  harness?.close()
})

describe('D1 — the sweep never deletes a key a live asset row still references', () => {
  it('retires the intent instead of deleting the object, and says so loudly', async () => {
    await seedAsset({ id: 'live-a1', originalKey: LIVE_KEY })
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY])

    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    // The object survives.
    expect(r2.delete).not.toHaveBeenCalledWith(LIVE_KEY)
    // The bad intent does not linger: it is retired, not left pending to be
    // re-claimed (and re-deleted) on every 15-minute cron pass.
    const after = await ledger()
    expect(after).toHaveLength(1)
    expect(after[0]?.status).not.toBe('pending')
    expect(after[0]?.status).not.toBe('sent')
    // And the contract shape stays { deleted, failed }.
    expect(result).toEqual({ deleted: 0, failed: 0 })

    const guard = events('error', 'r2_gc_intent_for_live_asset')
    expect(guard.length).toBeGreaterThan(0)
    expect(String(guard[0]?.tenantId)).toBe(T1)
    // The payload is a BOUNDED sample, never an unbounded key dump.
    expect(Array.isArray(guard[0]?.sampleKeys)).toBe(true)
    expect((guard[0]!.sampleKeys as string[]).length).toBeLessThanOrEqual(10)
    expect(JSON.stringify(guard)).toContain(LIVE_KEY)
  })

  it('a LIVE asset is protected through its variant keys too', async () => {
    await seedAsset({
      id: 'live-a1',
      originalKey: LIVE_KEY,
      variants: [{ id: 'v1', objectKey: LIVE_VARIANT_KEY }],
    })
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY, LIVE_VARIANT_KEY])

    const r2 = { delete: vi.fn(async () => undefined) }
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    expect(r2.delete).not.toHaveBeenCalled()
    const after = await ledger()
    expect(after.every((row) => row.status !== 'pending' && row.status !== 'sent')).toBe(true)
  })

  it('the guard is tenant-predicated: another tenant\'s live row does not retire my intent', async () => {
    // Same object_key, different tenant scope. T1 has no live row naming this
    // key, so T1's intent must still be executed even though the other tenant
    // owns a live asset with the identical key.
    await seedAsset({ id: 'live-a9', tenantId: 'tenant-other', originalKey: OTHER_TENANT_KEY })
    await r2GcRepository.enqueueKeys(db, T1, [OTHER_TENANT_KEY])

    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(r2.delete).toHaveBeenCalledWith(OTHER_TENANT_KEY)
    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(events('error', 'r2_gc_intent_for_live_asset')).toHaveLength(0)
    expect((await ledger())[0]?.status).toBe('sent')
  })

  it('cost discipline: one batched reference query per claimed chunk, not one per key', async () => {
    const keys = Array.from({ length: 6 }, (_, i) => `${ORPHAN_KEY}-${i}`)
    await r2GcRepository.enqueueKeys(db, T1, keys)

    const selectSpy = vi.spyOn(db, 'select')
    const r2 = { delete: vi.fn(async () => undefined) }
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
      limit: 50,
    })

    expect(r2.delete).toHaveBeenCalledTimes(6)
    // Two selects minimum are pre-existing (pruneTerminalRows + claim fallback);
    // the guard adds at most ceil(6 / chunk) = 1 more per claimed chunk.
    // Asserting "far fewer than one-per-key" is the load-bearing half.
    expect(selectSpy.mock.calls.length).toBeLessThan(6)
    selectSpy.mockRestore()
  })
})

describe('D1b — the legitimate reclaim path still works', () => {
  it('deletes a key whose parent asset is soft-deleted and marks it sent', async () => {
    await seedAsset({
      id: 'soft-a2',
      originalKey: SOFT_KEY,
      deletedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(),
      variants: [{ id: 'v2', objectKey: `${SOFT_KEY}.thumb.webp` }],
    })
    await r2GcRepository.enqueueKeys(db, T1, [SOFT_KEY, `${SOFT_KEY}.thumb.webp`])

    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(result).toEqual({ deleted: 2, failed: 0 })
    expect(r2.delete).toHaveBeenCalledWith(SOFT_KEY)
    expect(r2.delete).toHaveBeenCalledWith(`${SOFT_KEY}.thumb.webp`)
    const after = await ledger()
    expect(after.every((row) => row.status === 'sent')).toBe(true)
    expect(events('error', 'r2_gc_intent_for_live_asset')).toHaveLength(0)
  })

  it('deletes a key whose asset row is simply gone (crash-replayed intent)', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])

    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(r2.delete).toHaveBeenCalledWith(ORPHAN_KEY)
    expect((await ledger())[0]?.status).toBe('sent')
  })
})

describe('D2 — claimPending leases the row instead of handing out a shared view', () => {
  it('two concurrent claims over the same pending set partition it, never overlap', async () => {
    const keys = ['k1', 'k2', 'k3', 'k4'].map((k) => `${T1}/${k}`)
    await r2GcRepository.enqueueKeys(db, T1, keys)

    const [first, second] = await Promise.all([
      r2GcRepository.claimPending(db, 10, T1),
      r2GcRepository.claimPending(db, 10, T1),
    ])

    const owned = new Set(first.map((row) => row.id))
    expect(second.every((row) => !owned.has(row.id))).toBe(true)
    // No row may be held by both sweeps — that is the double-delete precondition.
    expect(first.length + second.length).toBeLessThanOrEqual(keys.length)
  })

  it('a leased row is not reclaimable while the lease is held', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])

    const claimed = await r2GcRepository.claimPending(db, 10, T1)
    expect(claimed).toHaveLength(1)

    expect(await r2GcRepository.claimPending(db, 10, T1)).toHaveLength(0)
  })

  it('two concurrent sweeps delete each key at most once and do not double-count attempts', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    const deleteCalls: string[] = []
    const mkR2 = () => ({
      delete: vi.fn(async (key: string) => {
        deleteCalls.push(key)
      }),
    })
    const r2a = mkR2()
    const r2b = mkR2()

    const [ra, rb] = await Promise.all([
      sweepR2GcOutbox(db, r2a as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 }),
      sweepR2GcOutbox(db, r2b as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 }),
    ])

    expect(deleteCalls).toHaveLength(1)
    expect(ra.deleted + rb.deleted).toBe(1)
    expect(ra.failed + rb.failed).toBe(0)
    const [row] = await ledger()
    expect(row?.status).toBe('sent')
    // Exactly one completion write touched the row, not one per sweeper.
    expect(row?.attempts).toBe(1)
  })

  it('concurrent sweeps cannot push a key to abandoned without that many REAL failures', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    const failing = () => ({
      delete: vi.fn(async () => {
        throw new Error('R2 unavailable')
      }),
    })

    for (let round = 0; round < R2_GC_MAX_ATTEMPTS; round++) {
      const [a, b] = await Promise.all([
        sweepR2GcOutbox(db, failing() as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 }),
        sweepR2GcOutbox(db, failing() as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 }),
      ])
      expect(a.failed + b.failed).toBeLessThanOrEqual(1)
      const [row] = await ledger()
      if (row) await makeDue(row.id)
    }

    const [row] = await ledger()
    // One increment per genuinely attempted delete — never two per round.
    expect(row?.attempts).toBe(R2_GC_MAX_ATTEMPTS)
    expect(row?.status).toBe('abandoned')
  })

  it('an expired lease is reclaimed, so a crashed sweep cannot strand a key', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    const claimed = await r2GcRepository.claimPending(db, 10, T1)
    expect(claimed).toHaveLength(1)
    // Simulate the lease elapsing.
    await harness.execute('UPDATE r2_gc_outbox SET next_attempt_at = ? WHERE id = ?', [
      new Date(Date.now() - 1000).toISOString(),
      claimed[0]!.id,
    ])

    expect(await r2GcRepository.claimPending(db, 10, T1)).toHaveLength(1)
  })
})

describe('D2b — markFailedByKey increments the row THIS sweep holds', () => {
  it('a stale claim token cannot spend another holder’s retry budget', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    const held = await r2GcRepository.claimPending(db, 10, T1)
    const token = held[0]!.nextAttemptAt
    expect(typeof token).toBe('string')

    await r2GcRepository.markFailedByKey(db, ORPHAN_KEY, T1, token)
    expect((await ledger())[0]?.attempts).toBe(1)

    // The same (now superseded) token belongs to nobody: it must be a no-op.
    await r2GcRepository.markFailedByKey(db, ORPHAN_KEY, T1, token)
    expect((await ledger())[0]?.attempts).toBe(1)
  })

  it('an unfenced markFailed keeps working (documented legacy caller shape)', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])

    await r2GcRepository.markFailedByKey(db, ORPHAN_KEY, T1)

    const [row] = await ledger()
    expect(row?.attempts).toBe(1)
    expect(row?.status).toBe('pending')
  })
})

describe('D3b — the guard is the protection the producer-side try/catch cannot be', () => {
  /**
   * The exact window assets.service.hardDelete documents: enqueueKeys commits,
   * then the invocation dies BEFORE deleteByIds runs (Worker aborted mid-await).
   * No catch block executes, so no compensation happens — the ledger is left
   * holding a pending intent for an asset row that is still live. This test
   * reproduces that state directly (enqueue without any row delete) and proves
   * the reclaim-side guard, not the try/catch, is what saves the object.
   */
  it('a stranded intent from the abort window is retired instead of executed', async () => {
    await seedAsset({ id: 'live-a1', originalKey: LIVE_KEY })
    // Intent durable, rows untouched — exactly the post-abort state.
    const enqueued = await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY])
    expect(enqueued).toBe(true)
    expect((await ledger())[0]?.status).toBe('pending')

    const r2 = { delete: vi.fn(async () => undefined) }
    const first = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(r2.delete).not.toHaveBeenCalled()
    expect(first).toEqual({ deleted: 0, failed: 0 })
    expect((await ledger())[0]?.status).toBe('cancelled')

    // And it stays retired: the next cron pass must not re-claim a live key.
    const second = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )
    expect(second).toEqual({ deleted: 0, failed: 0 })
    expect(r2.delete).not.toHaveBeenCalled()
  })

  it('the UNSCOPED system sweep (main.ts asset_gc) guards each row under its own tenant', async () => {
    // The cron calls with tenantId undefined. `row.tenantId` is the assets
    // scope, so protection must not silently disappear on this path.
    await seedAsset({ id: 'live-a1', originalKey: LIVE_KEY })
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY])

    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>)

    expect(result).toEqual({ deleted: 0, failed: 0 })
    expect(r2.delete).not.toHaveBeenCalled()
    expect((await ledger())[0]?.status).toBe('cancelled')
    expect(events('error', 'r2_gc_intent_for_live_asset').length).toBeGreaterThan(0)
  })

  it('an unscoped sweep still reclaims another tenant’s genuinely dead key in the same pass', async () => {
    await seedAsset({ id: 'live-a1', originalKey: LIVE_KEY })
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY])
    await r2GcRepository.enqueueKeys(db, 'tenant-other', [ORPHAN_KEY])

    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>)

    expect(r2.delete).toHaveBeenCalledTimes(1)
    expect(r2.delete).toHaveBeenCalledWith(ORPHAN_KEY)
    expect(r2.delete).not.toHaveBeenCalledWith(LIVE_KEY)
    expect(result).toEqual({ deleted: 1, failed: 0 })
    const rows = await ledger()
    expect(rows.find((row) => row.object_key === LIVE_KEY)?.status).toBe('cancelled')
    expect(rows.find((row) => row.object_key === ORPHAN_KEY)?.status).toBe('sent')
  })
})

describe('D5 — hand-rolled / partial db objects still work (no UPDATE…RETURNING)', () => {
  /**
   * src/tests/assets/r2-gc.repository.test.ts passes objects that expose only
   * select()/update() chains without drizzle's getSQL()/returning(). The lease
   * must degrade to the legacy plain SELECT rather than throw or claim nothing,
   * and the live-row guard must still be able to read through a plain chain.
   */
  function fakeDb(pendingRows: Array<Record<string, unknown>>, liveKeys: string[] = []) {
    const updates: Array<{ set: Record<string, unknown>; where: unknown }> = []
    const select = vi.fn(() => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({ all: async () => pendingRows }),
            // no returning(): the lease path must fall through
          }),
        }),
      }),
    }))
    const update = vi.fn(() => ({
      set: (values: Record<string, unknown>) => {
        const entry = { set: values, where: undefined as unknown }
        updates.push(entry)
        return {
          where: (cond: unknown) => {
            entry.where = cond
            return Promise.resolve(undefined)
          },
        }
      },
    }))
    const db = { select, update, _updates: updates, _liveKeys: liveKeys }
    return db as unknown as Database & { _updates: typeof updates; _select: typeof select }
  }

  it('claimPending degrades to the plain SELECT and returns the stub rows', async () => {
    const rows = [
      {
        id: 'a',
        tenantId: T1,
        objectKey: 'k1',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]
    const db = fakeDb(rows)

    const claimed = await r2GcRepository.claimPending(db, 10, T1)

    expect(claimed).toEqual(rows)
  })

  it('the sweep still runs on a partial driver and never throws into the caller', async () => {
    const rows = [
      {
        id: 'a',
        tenantId: T1,
        objectKey: ORPHAN_KEY,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]
    const db = fakeDb(rows)
    const r2 = { delete: vi.fn(async () => undefined) }

    const result = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    // Contract preserved on degraded drivers: { deleted, failed }.
    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(r2.delete).toHaveBeenCalledWith(ORPHAN_KEY)
  })

  it('cancelKeys reports 0 and does not throw on a driver without update', async () => {
    const noUpdate = { select: vi.fn() } as unknown as Database
    expect(await r2GcRepository.cancelKeys(noUpdate, T1, ['k1'])).toBe(0)
    expect(await r2GcRepository.cancelKeys({} as Database, T1, ['k1'])).toBe(0)
    expect(await r2GcRepository.cancelKeys({} as Database, T1, [])).toBe(0)
  })
})

describe('D4 — r2.delete rejection is attributed to the held row', () => {
  it('the sweep fences the failure write with the claim token and reports { deleted, failed }', async () => {
    await seedAsset({ id: 'live-a1', originalKey: LIVE_KEY })
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY, LIVE_KEY])

    const r2 = {
      delete: vi.fn(async (key: string) => {
        if (key === ORPHAN_KEY) throw new Error('R2 boom')
      }),
    }
    const result = await sweepR2GcOutbox(
      db,
      r2 as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(result).toEqual({ deleted: 0, failed: 1 })
    const rows = await ledger()
    const orphan = rows.find((row) => row.object_key === ORPHAN_KEY)
    const live = rows.find((row) => row.object_key === LIVE_KEY)
    expect(orphan?.attempts).toBe(1)
    expect(orphan?.status).toBe('pending')
    // The live key consumed no attempt: it was never worth an r2.delete.
    expect(live?.status).not.toBe('pending')
    expect(r2.delete).not.toHaveBeenCalledWith(LIVE_KEY)
  })
})
