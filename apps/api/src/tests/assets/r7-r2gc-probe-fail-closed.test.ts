/**
 * ROUND 7 / DEFECT 1 — the live-reference guard must not fail OPEN.
 *
 * `findKeysReferencedByLiveAssets` is the ONLY thing standing between
 * `sweepR2GcOutbox` and `r2.delete(key)` for a key whose asset row may still be
 * live. Pre-fix it swallowed every per-chunk query error (log-only, `catch` at
 * r2-gc.repository.ts:712-718) and returned whatever it had collected, and the
 * no-`select` branch (:683) returned an empty set. The sweep then computed
 * `deletable = rows.filter((row) => !liveKeys.has(row.objectKey))` (:830) and
 * executed `await r2.delete(row.objectKey)` (:835) — so "could not read" was
 * interpreted as "confirmed unreferenced" and one transient D1 read error
 * permanently destroyed live content. The file's own outer fail-closed guard
 * (:777-793, `r2_gc_live_reference_guard_failed`) could never see the common
 * failure because the helper ate it first.
 *
 * Hypotheses converted into tests:
 *  H1 a transient read error on the probe deletes nothing (not "everything").
 *  H2 the rows from an aborted pass stay claimable, so the outage costs GC
 *     latency and not the objects.
 *  H3 "unknown" is NOT routed into the `cancelKeys` retirement path: the
 *     critical coupling with Defect 2 is that retiring an unverified key turns a
 *     transient outage into a permanent R2 leak (a cancelled row used to make
 *     every later legitimate intent for that key a silent no-op). Confirmed
 *     live retires; unknown stays pending.
 *  H4 the helper reports the failure to its caller instead of returning a
 *     partial answer — including for a driver that cannot answer at all.
 *  H5 a driver that CAN answer (any shape the committed stub drivers use) keeps
 *     working: degraded mock drivers must not be reinterpreted as "verified
 *     garbage" either, and the existing partial-driver suite must not regress.
 *
 * The injected fault is a read failure scoped to the guard's own tables
 * (`assets` / `asset_variants`), so the outbox reads the sweep needs
 * (prune/claim/mark) stay real D1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { assetVariants, assets } from '@/database/schema/assets.schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import * as r2GcModule from '../../assets/r2-gc.repository'
import {
  findKeysReferencedByLiveAssets,
  r2GcRepository,
  sweepR2GcOutbox,
} from '../../assets/r2-gc.repository'

/**
 * Rows a walk-shaped stub chain may be handed back before the read counts as
 * truncated. Read through the module namespace so this file also loads against
 * the pre-fix code; 50 is the committed chunk ceiling the probe must cover.
 */
const PROBE_PAGE =
  (r2GcModule as unknown as { R2_GC_LIVE_REF_PROBE_PAGE?: number }).R2_GC_LIVE_REF_PROBE_PAGE ?? 50

const T1 = 'tenant-acme'
const LIVE_KEY = 'tenants/acme/assets/live-a1/original/photo.jpg'
const LIVE_VARIANT_KEY = 'tenants/acme/assets/live-a1/variants/thumb.webp'
const ORPHAN_KEY = 'tenants/acme/assets/gone-a3/original/photo.jpg'
const OTHER_KEY = 'tenants/acme/assets/gone-a4/original/photo.jpg'

let harness: RealD1Harness
let brokenHarness: RealD1Harness
let db: Database
const fault = { failAfter: null as number | null, assetReads: 0 }
const logSpy = { warn: [] as string[], error: [] as string[], info: [] as string[] }
let restoreLog: (() => void) | undefined

function breakAllLiveReads(): void {
  fault.failAfter = 0
}
function breakLiveReadsAfter(n: number): void {
  fault.failAfter = n
}
function healLiveReads(): void {
  fault.failAfter = null
  fault.assetReads = 0
}

/** Any structured line on any stream, keyed by message name. */
function events(name: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const line of [...logSpy.warn, ...logSpy.error, ...logSpy.info]) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      if (parsed.message === name) out.push(parsed)
    } catch {
      // non-JSON console noise is not our event
    }
  }
  return out
}

/**
 * Fault injection, honest version: the guard's own reads are re-routed to a
 * SECOND real D1 harness created without migrations, so a broken probe fails the
 * way a real transient D1 read failure fails — inside the driver, on a genuine
 * drizzle chain, with no hand-rolled thenable and nothing about the guard's SQL
 * shape stubbed. Everything else (the outbox prune select, the lease
 * UPDATE…RETURNING, markSent/markFailed, the inserts) stays on the migrated
 * harness, so a failure here can only mean the guard mishandled its own read.
 */
function withBreakableLiveReads(real: Database, broken: Database): Database {
  const select = (config?: unknown) => ({
    from: (table: unknown) => {
      const touchesAssetTables = table === assets || table === assetVariants
      if (touchesAssetTables) fault.assetReads += 1
      const armed =
        touchesAssetTables && fault.failAfter !== null && fault.assetReads > fault.failAfter
      const target = (armed ? broken : real) as unknown as {
        select: (c?: unknown) => { from: (t: unknown) => unknown }
      }
      return target.select(config).from(table)
    },
  })
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'select') return select
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value
    },
  }) as unknown as Database
}

type LedgerRow = {
  id: string
  object_key: string
  status: string
  attempts: number
  next_attempt_at: string | null
}

async function ledger(): Promise<LedgerRow[]> {
  const r = await harness.execute(
    'SELECT id, object_key, status, attempts, next_attempt_at FROM r2_gc_outbox ORDER BY object_key'
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    object_key: String(row[1]),
    status: String(row[2]),
    attempts: Number(row[3]),
    next_attempt_at: row[4] == null ? null : String(row[4]),
  }))
}

async function seedLiveAsset(): Promise<void> {
  const ts = new Date().toISOString()
  await db.insert(assets).values({
    id: 'live-a1',
    tenantId: T1,
    filename: 'live-a1.jpg',
    mimeType: 'image/jpeg',
    size: 128,
    originalKey: LIVE_KEY,
    deletedAt: null,
    createdAt: ts,
    updatedAt: ts,
  })
  await db.insert(assetVariants).values({
    id: 'v1',
    assetId: 'live-a1',
    variant: 'thumbnail',
    format: 'webp',
    objectKey: LIVE_VARIANT_KEY,
    createdAt: ts,
  })
}

/** Defeat the claim lease the way wall-clock time would. */
async function expireLeases(): Promise<void> {
  await harness.execute(
    'UPDATE r2_gc_outbox SET next_attempt_at = ? WHERE status = ?',
    [new Date(Date.now() - 60_000).toISOString(), 'pending']
  )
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
  healLiveReads()
  harness = await createRealD1()
  // Same driver, no schema: every read this one attempts is a real D1 error.
  brokenHarness = await createRealD1({ migrate: false })
  db = withBreakableLiveReads(createDb(harness.db), createDb(brokenHarness.db))
  logSpy.warn.length = 0
  logSpy.error.length = 0
  logSpy.info.length = 0
  const w = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    logSpy.warn.push(String(a[0]))
  })
  const e = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    logSpy.error.push(String(a[0]))
  })
  const i = vi.spyOn(console, 'info').mockImplementation((...a: unknown[]) => {
    logSpy.info.push(String(a[0]))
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
  brokenHarness?.close()
})

describe('H1 — an unreadable live-reference probe deletes nothing', () => {
  it('a transient D1 read error yields ZERO r2.delete calls, not a full delete pass', async () => {
    // Genuinely orphaned keys: the correct answer is "delete them". Under the
    // fail-open guard, "cannot read" and "read: nothing live" produced the same
    // empty set, so an outage deleted exactly what a healthy pass would.
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY, OTHER_KEY])
    breakAllLiveReads()

    const r2 = recordingR2()
    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(r2.delete).not.toHaveBeenCalled()
    expect(r2.deleted).toHaveLength(0)
    // Contract shape is unchanged: the pass reports nothing attempted.
    expect(result).toEqual({ deleted: 0, failed: 0 })
  })

  it('a live key is still protected while the probe is broken (no fail-open, no fail-through)', async () => {
    await seedLiveAsset()
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY, LIVE_VARIANT_KEY, ORPHAN_KEY])
    breakAllLiveReads()

    const r2 = recordingR2()
    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(r2.delete).not.toHaveBeenCalled()
    expect(result).toEqual({ deleted: 0, failed: 0 })
    // Every row survives as pending: nothing was proven about any of them.
    const after = await ledger()
    expect(after).toHaveLength(3)
    expect(after.every((row) => row.status === 'pending')).toBe(true)
    expect(after.every((row) => row.attempts === 0)).toBe(true)
  })

  it('the failure is reported twice: per chunk by the helper and by the outer fail-closed guard', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    breakAllLiveReads()

    const r2 = recordingR2()
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    expect(events('r2_gc_live_reference_check_failed').length).toBeGreaterThan(0)
    expect(events('r2_gc_live_reference_guard_failed').length).toBeGreaterThan(0)
  })
})

describe('H2 — an aborted pass costs GC latency, not objects', () => {
  it('the outbox row is left pending and claimable, and the next healthy pass reclaims and deletes it', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    breakAllLiveReads()

    const r2 = recordingR2()
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    const during = await ledger()
    expect(during).toHaveLength(1)
    expect(during[0]?.status).toBe('pending')
    expect(during[0]?.attempts).toBe(0)
    expect(during[0]?.next_attempt_at).not.toBeNull() // still leased, then simply reclaimed

    // The outage clears. Expire the lease the way time would and sweep again.
    healLiveReads()
    await expireLeases()
    const second = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(second).toEqual({ deleted: 1, failed: 0 })
    expect(r2.delete).toHaveBeenCalledTimes(1)
    expect(r2.delete).toHaveBeenCalledWith(ORPHAN_KEY)
    const after = await ledger()
    expect(after[0]?.status).toBe('sent')
  })

  it('a probe outage never spends the retry budget', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    breakAllLiveReads()
    const r2 = recordingR2()

    for (let pass = 0; pass < 3; pass++) {
      await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })
      await expireLeases()
    }

    const [row] = await ledger()
    expect(row?.attempts).toBe(0)
    expect(row?.status).toBe('pending')
    expect(r2.delete).not.toHaveBeenCalled()
  })
})

describe('H3 — "unknown" must not be routed into the cancelKeys retirement path', () => {
  it('an unreadable pass does not retire the intent and does not log a retirement', async () => {
    // The data-loss half is closed by the outer guard; the leak half is closed
    // here. If unreadable keys were treated as LIVE, they would be cancelled —
    // and a cancelled row silently swallowed every later legitimate intent
    // (Defect 2), turning one transient outage into a permanent R2 leak.
    await r2GcRepository.enqueueKeys(db, T1, [ORPHAN_KEY])
    breakAllLiveReads()

    const r2 = recordingR2()
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    const [row] = await ledger()
    expect(row?.status).not.toBe('cancelled')
    expect(row?.status).toBe('pending')
    expect(events('r2_gc_intent_for_live_asset')).toHaveLength(0)
    expect(events('r2_gc_live_reference_guard_failed').length).toBeGreaterThan(0)
  })

  it('a confirmed-live key still retires as cancelled once reads recover', async () => {
    await seedLiveAsset()
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY])
    breakAllLiveReads()

    const r2 = recordingR2()
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })
    expect((await ledger())[0]?.status).toBe('pending')

    healLiveReads()
    await expireLeases()
    await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, { tenantId: T1 })

    expect(r2.delete).not.toHaveBeenCalled()
    expect((await ledger())[0]?.status).toBe('cancelled')
    expect(events('r2_gc_intent_for_live_asset').length).toBeGreaterThan(0)
  })
})

describe('H4 — the helper reports unverified instead of returning a partial answer', () => {
  it('rejects when a chunk read fails', async () => {
    await seedLiveAsset()
    breakAllLiveReads()
    await expect(findKeysReferencedByLiveAssets(db, T1, [LIVE_KEY, ORPHAN_KEY])).rejects.toBeInstanceOf(
      Error
    )
  })

  it('rejects when one chunk of a multi-chunk walk fails rather than returning the earlier chunks', async () => {
    await seedLiveAsset()
    // chunkSize 1: chunk 1 answers fully (originals, live-parent subquery,
    // variants = 3 reads) and DOES find LIVE_KEY; chunk 2's first read is the one
    // that fails. A partial answer must not be returned as if it were complete.
    breakLiveReadsAfter(3)
    await expect(
      findKeysReferencedByLiveAssets(db, T1, [LIVE_KEY, ORPHAN_KEY], 1)
    ).rejects.toBeInstanceOf(Error)
  })

  it('rejects on a driver that cannot read at all instead of declaring every key unreferenced', async () => {
    const noSelect = { insert: vi.fn(), update: vi.fn() } as unknown as Database
    await expect(findKeysReferencedByLiveAssets(noSelect, T1, [ORPHAN_KEY])).rejects.toBeInstanceOf(
      Error
    )
    await expect(findKeysReferencedByLiveAssets({} as Database, T1, [ORPHAN_KEY])).rejects.toBeInstanceOf(
      Error
    )
  })

  it('an empty key list is still a trivially verified answer (no throw, no query)', async () => {
    const select = vi.fn()
    const noSelect = { insert: select } as unknown as Database
    const empty = await findKeysReferencedByLiveAssets(noSelect, T1, [])
    expect(empty.size).toBe(0)
    expect(select).not.toHaveBeenCalled()
    breakAllLiveReads()
    const emptyToo = await findKeysReferencedByLiveAssets(db, T1, ['', ''])
    expect(emptyToo.size).toBe(0)
  })
})

describe('H5 — a driver that CAN answer is still authoritative (no regression on stub chains)', () => {
  /**
   * The committed partial-driver suites (r2-gc.repository.test.ts,
   * r6r-r2gc-live-asset-guard.test.ts D5) hand the sweep hand-rolled chains that
   * resolve to a builder object rather than an array. Those chains DO answer, so
   * the guard must read them (and report "no live keys") rather than abort the
   * pass — and, conversely, must not turn an unanswerable shape into proof.
   */
  it('reads through a plain chain whose where() resolves to a row array', async () => {
    const rows = [{ objectKey: ORPHAN_KEY, status: 'pending' }]
    const stub = {
      select: () => ({
        from: () => ({
          where: () => ({ all: async () => rows }),
        }),
      }),
    } as unknown as Database

    const found = await findKeysReferencedByLiveAssets(stub, T1, [ORPHAN_KEY])
    expect(found.size).toBe(0)
  })

  it('reads through a plain chain that only exposes orderBy -> limit -> all', async () => {
    const rows = [{ key: LIVE_KEY }]
    const stub = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({ all: async () => rows }),
            }),
          }),
        }),
      }),
    } as unknown as Database

    const found = await findKeysReferencedByLiveAssets(stub, T1, [LIVE_KEY])
    expect(found.has(LIVE_KEY)).toBe(true)
  })

  it('rejects a chain shape that yields no row array at all', async () => {
    const stub = {
      select: () => ({
        from: () => ({
          where: () => ({ notAQueryResult: true }),
        }),
      }),
    } as unknown as Database

    await expect(findKeysReferencedByLiveAssets(stub, T1, [ORPHAN_KEY])).rejects.toBeInstanceOf(Error)
  })

  it('a capped probe page that comes back full cannot prove absence', async () => {
    // Every row of the page is a live key: the read is indistinguishable from a
    // truncated one, so the whole chunk must be treated as unverifiable.
    const rows = Array.from({ length: PROBE_PAGE }, (_, i) => ({ key: `${ORPHAN_KEY}-${i}` }))
    const stub = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({ all: async () => rows }),
            }),
          }),
        }),
      }),
    } as unknown as Database
    const keys = rows.map((r) => r.key)

    await expect(findKeysReferencedByLiveAssets(stub, T1, keys, PROBE_PAGE)).rejects.toBeInstanceOf(
      Error
    )
  })

  it('the healthy real-D1 path is unchanged: live keys found, dead keys absent', async () => {
    await seedLiveAsset()
    await r2GcRepository.enqueueKeys(db, T1, [LIVE_KEY, LIVE_VARIANT_KEY, ORPHAN_KEY])

    const found = await findKeysReferencedByLiveAssets(db, T1, [LIVE_KEY, LIVE_VARIANT_KEY, ORPHAN_KEY])
    expect([...found].sort()).toEqual([LIVE_KEY, LIVE_VARIANT_KEY].sort())

    const r2 = recordingR2()
    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })
    expect(r2.delete).toHaveBeenCalledTimes(1)
    expect(r2.delete).toHaveBeenCalledWith(ORPHAN_KEY)
    expect(result).toEqual({ deleted: 1, failed: 0 })
    const after = await ledger()
    expect(after.find((row) => row.object_key === ORPHAN_KEY)?.status).toBe('sent')
    expect(after.find((row) => row.object_key === LIVE_KEY)?.status).toBe('cancelled')
  })
})
