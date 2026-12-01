/**
 * ROUND 10 / LANE pi3 — the outbox drain was unreachable on an idle GC pass.
 *
 * `gcSoftDeleted` returned at `stale.length === 0` BEFORE calling
 * `sweepR2GcOutbox`, and `sweepR2GcOutbox` inside this function is the ONLY drain
 * site for `r2_gc_outbox` in the whole of src/ (verified by grep: the sole other
 * reference is the import in main.ts's comment). Consequence: a tenant whose
 * soft-deleted asset rows were already hard-deleted — which is the normal steady
 * state after any successful GC pass — kept its `pending` outbox rows forever.
 * Those rows are owed R2 deletes recorded by `enqueueKeys` when an object delete
 * failed (crash, transient R2 error, media replace), so the objects stayed billed
 * and retained with no reclaim path, while every `asset_gc` cron pass reported a
 * clean sweep.
 *
 * Hypotheses pinned here:
 *  H1 an owed delete is reclaimed by a cron pass that finds NO stale asset rows;
 *  H2 the same pass on a genuinely empty outbox stays a no-op (no spurious work,
 *     no false inconclusive report);
 *  H3 the inconclusive channel still surfaces on the no-stale-rows path, because
 *     that is now the common path for the cron.
 *
 * Harness idiom (real D1 + enqueueKeys seeding) copied from
 * src/tests/assets/r10pi2-r2gc-claim-inconclusive.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import type { Env } from '@/env'
import { r2GcRepository } from '../../assets/r2-gc.repository'
import { assetsService } from '../../assets/assets.service'

const TENANT = 'tenant-acme'
const OWED_KEY = 'tenants/acme/assets/gone-1/original/owed.jpg'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

const workerEnv = { DB: {}, CACHE: {}, MEDIA: {}, ASSETS: {} } as unknown as Env

/** R2 double: records every delete the sweep actually issued. */
function r2Double(impl?: (key: string) => Promise<void>) {
  return { delete: vi.fn(async (key: string) => impl?.(key)) }
}

/** No asset rows at all, so findSoftDeletedBefore can only return []. */
async function expectNoStaleRows() {
  const rows = await harness.db
    .prepare('select count(*) as n from assets')
    .first<{ n: number }>()
  expect(rows?.n).toBe(0)
}

describe('H1 — an idle GC pass must still drain owed R2 deletes', () => {
  it('deletes a pending outbox key even though no stale asset rows exist', async () => {
    await expectNoStaleRows()
    const enqueued = await r2GcRepository.enqueueKeys(db, TENANT, [OWED_KEY])
    expect(enqueued).toBe(true)

    const r2 = r2Double()
    const result = await assetsService.gcSoftDeleted(db, r2 as never, {}, workerEnv, undefined)

    // The customer failure: before the fix this never ran, so the object stayed
    // billed and retained forever.
    expect(r2.delete).toHaveBeenCalledWith(OWED_KEY)
    expect(result.deletedIds).toEqual([])

    const pending = await harness.db
      .prepare("select count(*) as n from r2_gc_outbox where status = 'pending'")
      .first<{ n: number }>()
    expect(pending?.n).toBe(0)
  })
})

describe('H2 — a truly empty outbox stays a no-op', () => {
  it('issues no R2 delete and reports no failure when nothing is owed', async () => {
    await expectNoStaleRows()
    const r2 = r2Double()

    const result = await assetsService.gcSoftDeleted(db, r2 as never, {}, workerEnv, undefined)

    expect(r2.delete).not.toHaveBeenCalled()
    expect(result.deletedIds).toEqual([])
    expect(result.r2Failures).toEqual([])
    // Presence-only contract (lane pi2): a healthy idle sweep must not carry r2Gc.
    expect((result as { r2Gc?: unknown }).r2Gc).toBeUndefined()
  })
})

describe('H3 — an unreadable outbox is inconclusive on the idle path too', () => {
  it('reports the sweep as inconclusive rather than clean', async () => {
    await r2GcRepository.enqueueKeys(db, TENANT, [OWED_KEY])
    await expectNoStaleRows()

    // Poison only the outbox READS, leaving the assets query intact, so the pass
    // reaches the sweep with zero stale rows and the claim fails there.
    const inner = harness.db
    const poisoned = {
      prepare(sql: string) {
        const lower = sql.toLowerCase()
        const touchesLedger = lower.includes('r2_gc_outbox')
        if (touchesLedger && !lower.includes('delete from') && !lower.includes('insert into')) {
          return {
            bind: () => poisoned.prepare(sql),
            all: async () => {
              throw new Error('simulated D1 outage (idle-path claim read)')
            },
            first: async () => {
              throw new Error('simulated D1 outage (idle-path claim read)')
            },
            run: async () => {
              throw new Error('simulated D1 outage (idle-path claim read)')
            },
            raw: async () => {
              throw new Error('simulated D1 outage (idle-path claim read)')
            },
          }
        }
        return inner.prepare(sql)
      },
      batch: (statements: unknown[]) => inner.batch(statements as never),
      exec: (sql: string) => inner.exec(sql),
      dump: () => inner.dump(),
    } as unknown as D1Database

    const r2 = r2Double()
    const result = await assetsService.gcSoftDeleted(
      createDb(poisoned),
      r2 as never,
      {},
      workerEnv,
      undefined
    )

    expect((result as { r2Gc?: { inconclusive?: boolean } }).r2Gc?.inconclusive).toBe(true)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  mock.restore()
})
