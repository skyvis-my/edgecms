/**
 * ROUND 10 LANE δ — DEFECT 1 (High): a KV READ failure must degrade to a cache
 * miss, never to a 500 on every public content route.
 *
 * Anchors (cache/kv.service.ts, re-read at write time):
 *  - `getSnapshot` did `const value = await kv.get(key)` unguarded (:426 pre-fix).
 *  - `getCurrentVersion` did `await readVersionRecord(...)` unguarded (:286 pre-fix).
 *  - Callers await both without a guard: public.service.ts:626/629 (list),
 *    :733/736 (entry), :813/816 (singleton); public.controller.ts:335/396/436 does
 *    not wrap the service call, so the rejection lands in app.ts:543 `onError` -> 500.
 *  - The file already models KV exceptions on the increment path (:360-383 pre-fix)
 *    and already states the rule for itself above `putSnapshot`'s TTL clamp
 *    (:468-471 pre-fix): an unusual key "must degrade to 'not cached', never to a
 *    failed request for content that was already generated." A read-side exception
 *    violates the rule the file wrote for itself. The write path is already
 *    deliberately swallowed (public.service.ts:203-221).
 *
 * Breakage hypotheses, each converted into an assertion below:
 *  H1 `kv.get` rejects -> `getSnapshot` throws -> route 500s while D1 is healthy.
 *  H2 `kv.get` rejects -> `getCurrentVersion` throws -> route 500s.
 *  H3 the naive fix (catch -> return 1) makes the version go BACKWARDS during an
 *     outage, resurrecting `v1:` keys a peer isolate already invalidated — the exact
 *     state the high-water map exists to prevent. So the fallback is
 *     `observedVersion(cacheKey)`, pinned here.
 *  H4 a silent fallback is the failure mode this program prohibits: the request must
 *     succeed AND the operator must be able to tell it degraded.
 *  H5 the guard must NOT leak into `incrementVersion`: a purge bump whose baseline
 *     could not be read must fail loudly, because `invalidateByTags` turns that into
 *     `failedKeys` and commands/engine.ts withholds the purge certification on it.
 *
 * F3 of the audit fleet confirmed by grep that NO existing test anywhere made
 * `kv.get` reject (only `put`/`incrementVersion` rejections:
 * tests/cache/invalidation.service.test.ts:87, cache/invalidation.service.fanout.test.ts:110,
 * tests/cache/r9rho-cache-purge-retry.test.ts:78-117). This file closes that gap.
 *
 * Mitigating context stated for the record: CDN `stale-if-error=86400` masks this for
 * already-cached paths, which is why it has not burned yet.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { kvService } from '@/cache/kv.service'
import { publicService } from '@/public/public.service'
import { logger } from '@/observability/logger'
import { getMetric, resetMetrics } from '@/observability/metrics'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const OUTAGE = 'delta-simulated-kv-outage'
const TENANT = 'tenant-kvread'
const COLLECTION_ID = 'col-kvread'
const SLUG = 'kvreadpages'
const PAST = '2001-02-03T04:05:06.000Z'
/** Longer than VERSION_CACHE_TTL_SECONDS (10s) — see the regression test below. */
const L1_PAST_TTL_MS = 11_000

let harness: RealD1Harness
let db: Database
let warnEvents: Array<[string, Record<string, unknown>]>
let originalTime: number

/**
 * Fake KV whose `get` can be switched to REJECT.
 *
 * Deliberately exposes no `getWithMetadata`: `readVersionRecord` then reaches the
 * counter through `binding.get`, which is the operation the finding names.
 */
function createKv() {
  const store = new Map<string, string>()
  const state = {
    getThrows: false,
    getCalls: [] as string[],
    putCalls: [] as Array<{ key: string; expirationTtl: number | undefined }>,
  }
  const kv = {
    async get(key: string): Promise<string | null> {
      state.getCalls.push(key)
      if (state.getThrows) throw new Error(OUTAGE)
      return store.get(key) ?? null
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
      state.putCalls.push({ key, expirationTtl: options?.expirationTtl })
      store.set(key, value)
    },
    async delete(key: string): Promise<void> {
      store.delete(key)
    },
  } as unknown as KVNamespace
  return { kv, state, store }
}

function eventsFor(event: string): Array<Record<string, unknown>> {
  return warnEvents.filter(([message]) => message === event).map(([, context]) => context)
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await harness.execute(
    `INSERT INTO collections
       (id, name, slug, singleton, fields, defaultLocale, supportedLocales, createdAt, updatedAt, tenantId)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    [
      COLLECTION_ID,
      SLUG,
      SLUG,
      0,
      JSON.stringify([{ name: 'title', type: 'text', localizable: false }]),
      'en',
      JSON.stringify(['en']),
      PAST,
      PAST,
      TENANT,
    ]
  )
  await harness.execute(
    `INSERT INTO entries
       (id, collectionId, slug, status, data, version, createdAt, updatedAt, publish_at, unpublish_at, tenant_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    [
      'e-kvread-live',
      COLLECTION_ID,
      'e-kvread-live',
      'published',
      JSON.stringify({ title: 'readable during an outage' }),
      1,
      PAST,
      PAST,
      PAST,
      null,
      TENANT,
    ]
  )

  kvService.__resetInMemorySnapshotCacheForTests()
  resetMetrics()
  originalTime = Date.now()
  warnEvents = []
  vi.spyOn(logger, 'warn').mockImplementation(
    (message: string, context: Record<string, unknown> = {}) => {
      warnEvents.push([message, context])
    }
  )
})

afterEach(() => {
  setSystemTime()
  vi.restoreAllMocks()
  harness.close()
  kvService.__resetInMemorySnapshotCacheForTests()
})

describe('getSnapshot treats a KV read exception as a miss (H1)', () => {
  it('resolves null instead of throwing when kv.get rejects', async () => {
    const { kv, state } = createKv()
    state.getThrows = true
    const key = 'tenant-kvread:v1:snapshot:kvreadpages:en:list:1:20:none'

    // Pre-fix this awaited expression rejected and the rejection propagated
    // public.service.ts:629 -> public.controller.ts:335 -> app.ts:543 -> 500.
    const result = await kvService.getSnapshot(kv, key)

    expect(result).toBeNull()
    expect(state.getCalls).toEqual([key])
  })

  it('counts and logs the degradation instead of hiding it (H4)', async () => {
    const { kv, state } = createKv()
    state.getThrows = true

    expect(getMetric('cache_misses_total', { layer: 'kv', reason: 'read_failed' })).toBe(0)
    await kvService.getSnapshot(kv, 'tenant-kvread:v1:snapshot:kvreadpages:en:list')

    expect(getMetric('cache_misses_total', { layer: 'kv', reason: 'read_failed' })).toBe(1)
    const degraded = eventsFor('kv_snapshot_read_failed')
    expect(degraded.length).toBe(1)
    expect(String((degraded[0] ?? {}).error)).toContain(OUTAGE)
    // A real outage must be distinguishable from a plain "key absent" miss: the
    // unqualified kv-miss series is NOT what this path increments.
    expect(getMetric('cache_misses_total', { layer: 'kv' })).toBe(0)
  })

  it('does not poison the L1: the value is readable once KV recovers', async () => {
    const { kv, state, store } = createKv()
    const key = 'tenant-kvread:v1:snapshot:kvreadpages:en:entry:hello:r2'
    state.getThrows = true

    expect(await kvService.getSnapshot(kv, key)).toBeNull()

    state.getThrows = false
    store.set(key, JSON.stringify({ entries: [{ id: 'e1' }] }))
    expect(await kvService.getSnapshot(kv, key)).toEqual({ entries: [{ id: 'e1' }] })
  })
})

describe('getCurrentVersion never regresses on a KV read failure (H2/H3)', () => {
  it('resolves a usable version when nothing was ever observed', async () => {
    const { kv, state } = createKv()
    state.getThrows = true

    const version = await kvService.getCurrentVersion(kv, SLUG, 'en', TENANT)

    expect(version).toBe(1)
    expect(eventsFor('kv_version_read_failed').length).toBe(1)
    expect(getMetric('cache_version_read_failed_total', { fallback: 'isolate_high_water' })).toBe(1)
  })

  it('holds the isolate high-water across an outage instead of falling to 1 (H3)', async () => {
    const { kv, state, store } = createKv()
    store.set(`${TENANT}:version:${SLUG}:en`, '7')

    expect(await kvService.getCurrentVersion(kv, SLUG, 'en', TENANT)).toBe(7)

    // Force the 10s version L1 to expire WITHOUT clearing the high-water map: this
    // is the production shape of the bug (a hot isolate whose L1 aged out during a
    // KV outage). A naive `catch -> return 1` passes nothing else here.
    setSystemTime(originalTime + L1_PAST_TTL_MS)
    state.getThrows = true
    const degraded = await kvService.getCurrentVersion(kv, SLUG, 'en', TENANT)

    expect(degraded).toBe(7)
    expect(degraded).toBeGreaterThan(1)
    expect(kvService.__getVersionHighWaterForTests(SLUG, 'en', TENANT)).toBe(7)

    // Recovery: a bumped counter is still honored, so the outage left no sticky clamp.
    setSystemTime(originalTime + L1_PAST_TTL_MS * 2)
    state.getThrows = false
    store.set(`${TENANT}:version:${SLUG}:en`, '9')
    expect(await kvService.getCurrentVersion(kv, SLUG, 'en', TENANT)).toBe(9)
  })

  it('does not cache a fallback: the next request re-probes KV', async () => {
    const { kv, state } = createKv()
    state.getThrows = true

    await kvService.getCurrentVersion(kv, SLUG, 'fr', TENANT)
    await kvService.getCurrentVersion(kv, SLUG, 'fr', TENANT)

    // Two failed reads means two KV attempts. Caching the fallback would freeze a
    // bump that lands mid-outage behind a 10s L1 hit.
    expect(state.getCalls.filter((k) => k === `${TENANT}:version:${SLUG}:fr`).length).toBe(2)
  })
})

describe('the read guard does not leak into the write path (H5)', () => {
  it('incrementVersion still rejects when the version read fails', async () => {
    const { kv, state } = createKv()
    state.getThrows = true

    // A bump computed from a guessed baseline could re-publish a stale version and
    // RESURRECT invalidated keys. invalidateByTags needs this rejection to report
    // `failedKeys`, which is what withholds the purge certification in engine.ts.
    await expect(kvService.incrementVersion(kv, SLUG, 'en', TENANT)).rejects.toThrow(OUTAGE)
    expect(state.putCalls.length).toBe(0)
  })
})

describe('the public list route survives a KV outage (H1+H2, end to end)', () => {
  it('generates from D1 and serves the payload instead of failing', async () => {
    const { kv, state } = createKv()
    state.getThrows = true

    const result = await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: SLUG,
      locale: 'en',
      page: 1,
      perPage: 20,
      tenantId: TENANT,
    })

    if (!result.success) {
      throw new Error(
        `expected a served snapshot during a KV outage, got ${JSON.stringify(
          (result as { error?: unknown }).error
        )}`
      )
    }
    const entries = (result.data as { payload: { entries?: unknown[] } }).payload.entries
    expect(Array.isArray(entries) ? entries.length : 0).toBe(1)
    // Both guarded reads actually ran (version, then snapshot) and the write path
    // still tries to populate KV for the next reader.
    expect(state.getCalls.length).toBeGreaterThanOrEqual(2)
    expect(state.putCalls.length).toBe(1)
    expect(getMetric('cache_version_read_failed_total', { fallback: 'isolate_high_water' })).toBe(1)
    expect(getMetric('cache_misses_total', { layer: 'kv', reason: 'read_failed' })).toBe(1)
  })
})
