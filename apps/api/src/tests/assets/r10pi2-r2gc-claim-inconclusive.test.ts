/**
 * ROUND 10 / LANE pi2 — DEFECT 1 (High)
 *
 * `sweepR2GcOutbox` converted a `claimPending` REJECTION into the IDENTICAL shape of
 * a genuinely idle outbox:
 *
 *   try { rows = await r2GcRepository.claimPending(...) }
 *   catch (err) { logger.warn('r2_gc_claim_failed', ...); return { deleted: 0, failed: 0 } }
 *   if (rows.length === 0) return { deleted: 0, failed: 0 }
 *
 * Consequence: during a D1 outage the `asset_gc` cron logged `cron_sweep_ok`, R2
 * objects that are owed a delete stayed billed forever, and nothing in src/ ever
 * calls `r2.list` to reclaim them. "A failure happened" was indistinguishable from
 * "there was nothing to do" — the exact convergence the project rule forbids.
 *
 * Hypotheses pinned here:
 *  H1 claimPending rejects  -> the result is NOT deep-equal to the idle-queue
 *     result (the failure mode is convergence, so the DIVERGENCE is pinned).
 *  H2 the rejection stays CONTAINED (no throw): sweepR2GcOutbox is on the asset-GC
 *     request path (assets.service.ts gcSoftDeleted <- POST /gc), and an escaping
 *     error would be strictly worse than the row it failed to reclaim.
 *  H3 a healthy-but-idle sweep is NOT reported inconclusive (no false positive), and
 *     neither is the live-reference-guard path, whose `{ deleted: 0, failed: 0 }`
 *     shape is pinned by committed tests (r7-r2gc-probe-fail-closed, r6r).
 *  H4 the outcome is counted and logged with an unambiguous reason prefix.
 *
 * Harness idiom (real D1 + statement poisoning) copied from
 * src/tests/assets/r8-prune-terminal-inconclusive.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { getMetric } from '@/observability/metrics'
import { isR2GcSweepInconclusive, r2GcRepository, sweepR2GcOutbox } from '../../assets/r2-gc.repository'
import { assetsService } from '../../assets/assets.service'

const T1 = 'tenant-acme'
const KEY_A = 'tenants/acme/assets/a1/original/owed-a.jpg'
const KEY_B = 'tenants/acme/assets/a2/original/owed-b.jpg'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

/**
 * Rejects every statement that READS or LEASES `r2_gc_outbox` (that is what
 * `claimPending` does, on both its lease and its fallback-SELECT paths) while
 * letting `delete from "r2_gc_outbox"` through, so the *prune* inconclusive
 * channel stays healthy and cannot be confused with the claim channel.
 */
function poisoningReads(inner: D1Database): D1Database {
  const poisoned = {
    bind: () => poisoned,
    all: async () => {
      throw new Error('simulated D1 outage (claim read)')
    },
    run: async () => {
      throw new Error('simulated D1 outage (claim read)')
    },
    first: async () => {
      throw new Error('simulated D1 outage (claim read)')
    },
    raw: async () => {
      throw new Error('simulated D1 outage (claim read)')
    },
  }
  return {
    prepare(sql: string) {
      const lower = sql.toLowerCase()
      const touchesLedger = lower.includes('"r2_gc_outbox"') || lower.includes('r2_gc_outbox')
      if (touchesLedger && !lower.includes('delete from')) return poisoned
      return inner.prepare(sql)
    },
    batch: (statements: unknown[]) => inner.batch(statements as never),
    exec: (sql: string) => inner.exec(sql),
    dump: () => inner.dump(),
  } as unknown as D1Database
}

const okR2 = () => ({ delete: vi.fn(async () => undefined) })

type SweepResultShape = { deleted: number; failed: number; inconclusive?: unknown; reason?: unknown }

/** Structural probe: does not require the fix to exist, so RED fails on assertions. */
const inconclusiveOf = (result: SweepResultShape): unknown => result.inconclusive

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

describe('H1 — a claimPending outage must not look like an idle outbox', () => {
  it('the outage result is NOT deep-equal to the idle-queue result', async () => {
    // Idle baseline: ledger exists, nothing pending, claim works.
    const idle = await sweepR2GcOutbox(db, okR2() as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })
    expect(idle).toEqual({ deleted: 0, failed: 0 })

    // Outage: a genuinely owed row is queued, then every claim read rejects.
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A, KEY_B])
    const broken = createDb(poisoningReads(harness.db))
    const outage = await sweepR2GcOutbox(
      broken,
      okR2() as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    // THE defect: these two were the same object shape. Pin the divergence.
    expect(outage).not.toEqual(idle)
    expect(inconclusiveOf(outage)).toBe(true)
    expect(inconclusiveOf(idle)).not.toBe(true)
  })

  it('keeps { deleted, failed } for existing consumers and carries a reason', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    const broken = createDb(poisoningReads(harness.db))

    const outage = await sweepR2GcOutbox(
      broken,
      okR2() as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    // Existing consumers (assets.service.ts) read only these two numbers.
    expect(outage.deleted).toBe(0)
    expect(outage.failed).toBe(0)
    // And the reason must not be able to masquerade as a benign diagnosis.
    expect(typeof outage.reason).toBe('string')
    expect(String(outage.reason)).toContain('R2 GC sweep inconclusive')
    expect(String(outage.reason)).toContain('claimPending failed')
    // The underlying failure is carried through (drizzle wraps the driver error, so
    // match the statement it names rather than the injected message verbatim).
    expect(String(outage.reason)).toMatch(/r2_gc_outbox|simulated D1 outage/)
    // Bounded: the reason also reaches the POST /gc response body.
    expect(String(outage.reason).length).toBeLessThanOrEqual(320)
  })

  it('the owed rows survive as pending and nothing is deleted', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A, KEY_B])
    const r2 = okR2()
    const broken = createDb(poisoningReads(harness.db))

    await sweepR2GcOutbox(broken, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    expect(r2.delete).not.toHaveBeenCalled()
    const rows = await harness.execute(
      'SELECT object_key, status FROM r2_gc_outbox WHERE tenant_id = ?',
      [T1]
    )
    expect(rows.rows).toHaveLength(2)
    expect(rows.rows.every((r) => String(r[1]) === 'pending')).toBe(true)
  })

  it('is counted and logged, and the log names the claim stage', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    const before = getMetric('r2_gc_sweep_inconclusive_total', { stage: 'claim' })
    const broken = createDb(poisoningReads(harness.db))

    await sweepR2GcOutbox(broken, okR2() as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    expect(getMetric('r2_gc_sweep_inconclusive_total', { stage: 'claim' })).toBe(before + 1)
    expect(lineHas('r2_gc_claim_failed')).toBe(true)
    expect(lineHas('inconclusive')).toBe(true)
  })
})

describe('H2 — containment: the request path must not turn housekeeping into a 500', () => {
  it('sweepR2GcOutbox resolves instead of rejecting when the claim read fails', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    const broken = createDb(poisoningReads(harness.db))

    const outcome: { ok?: SweepResultShape; err?: unknown } = await sweepR2GcOutbox(
      broken,
      okR2() as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )
      .then((value) => ({ ok: value }))
      .catch((err: unknown) => ({ err }))

    expect(outcome.err).toBeUndefined()
    expect(outcome.ok).toBeDefined()
  })

  it('gcSoftDeleted propagates the inconclusive sweep to its caller', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    // A stale soft-deleted asset so gcSoftDeleted does not early-return before the sweep.
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
    await harness.execute(
      `INSERT INTO assets (id, tenant_id, filename, mime_type, size, original_key, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ['gc-a1', T1, 'gc-a1.jpg', 'image/jpeg', 10, KEY_A, old, old, old]
    )
    const broken = createDb(poisoningReads(harness.db))
    const r2 = okR2()

    const result = (await assetsService.gcSoftDeleted(
      broken,
      r2 as unknown as R2Bucket,
      { olderThanDays: 30, tenantId: T1 }
    )) as { deletedIds: string[]; r2Failures: string[]; r2Gc?: SweepResultShape }

    expect(result.r2Gc?.inconclusive).toBe(true)
    expect(lineHas('asset_gc_sweep_inconclusive')).toBe(true)
  })
})

describe('H3 — no false positives', () => {
  it('a healthy idle sweep stays exactly { deleted: 0, failed: 0 }', async () => {
    const result = await sweepR2GcOutbox(db, okR2() as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })
    expect(result).toEqual({ deleted: 0, failed: 0 })
    expect(inconclusiveOf(result)).not.toBe(true)
  })

  it('a healthy sweep that deletes still reports { deleted, failed } with no inconclusive tag', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    const result = await sweepR2GcOutbox(db, okR2() as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })
    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(inconclusiveOf(result)).not.toBe(true)
  })

  it('the live-reference-guard pass keeps its committed { deleted: 0, failed: 0 } shape', async () => {
    // r7-r2gc-probe-fail-closed.test.ts and r6r-r2gc-live-asset-guard.test.ts pin
    // this path as "nothing attempted", deliberately untagged. Do not converge it
    // into the claim channel and do not regress it here.
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    const before = getMetric('r2_gc_sweep_inconclusive_total', { stage: 'claim' })

    const result = await sweepR2GcOutbox(db, okR2() as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(getMetric('r2_gc_sweep_inconclusive_total', { stage: 'claim' })).toBe(before)
  })
})

describe('H4 — the exported structural predicate agrees with the tag', () => {
  it('isR2GcSweepInconclusive separates the outage from the idle queue', async () => {
    const idle = await sweepR2GcOutbox(db, okR2() as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })
    await r2GcRepository.enqueueKeys(db, T1, [KEY_A])
    const broken = createDb(poisoningReads(harness.db))
    const outage = await sweepR2GcOutbox(
      broken,
      okR2() as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(isR2GcSweepInconclusive(outage)).toBe(true)
    expect(isR2GcSweepInconclusive(idle)).toBe(false)
    // Non-results must not read as inconclusive.
    expect(isR2GcSweepInconclusive(undefined)).toBe(false)
    expect(isR2GcSweepInconclusive(null)).toBe(false)
    expect(isR2GcSweepInconclusive({ deleted: 0, failed: 0, inconclusive: false })).toBe(false)
    expect(isR2GcSweepInconclusive({ deleted: 2, failed: 0, inconclusive: true })).toBe(true)
  })
})
