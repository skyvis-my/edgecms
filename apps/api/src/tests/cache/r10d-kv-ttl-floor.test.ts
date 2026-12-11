/**
 * ROUND 10 LANE δ — ASSESSMENT ITEM (kv.service.ts:474 pre-fix):
 * `const boundedTTL = Math.max(60, Math.min(ttl, 3600))` re-imposes a 60-second
 * floor that `computeBoundedTTL(..., hardMinTTL = 5)` (scheduling/ttl.service.ts:148-173)
 * deliberately removed for imminent publish/unpublish transitions.
 *
 * Verified reading of the two functions:
 *  - computeBoundedTTL can legitimately return 5..59s when a transition is close.
 *  - Cloudflare KV documents `expirationTtl` with a MINIMUM of 60 seconds: "Expiration
 *    targets that are less than 60 seconds into the future are not supported." So the
 *    floor in putSnapshot is NOT this project's anti-thrash policy — it is the platform's
 *    accepted range. Lowering it would make every short-TTL write FAIL, and because
 *    public.service.ts:203-221 swallows write errors and `writeFrozenMemorySnapshot` runs
 *    AFTER the awaited `kv.put`, a lowered floor would delete caching entirely for exactly
 *    the entries the scheduler tried to protect, plus add a KV error per request.
 *  => The KV clamp STAYS (pinned by T1/T2 and by the pre-existing
 *     tests/cache/kv.service.test.ts:125-133 "clamps TTL to minimum of 60 seconds").
 *  => The reachable half is the in-isolate L1, which pre-fix called
 *     `writeFrozenMemorySnapshot(key, data, getMemoryTTL(namespace), ...)` and therefore
 *     ignored the caller's TTL altogether, pinning a 5s answer for the full 60s
 *     `content` namespace TTL. That is the half this fix changed (memoryTtlForSnapshot),
 *     and it is what T3 pins — T3 is RED against the pre-fix code.
 *
 * Staleness bound chosen, in both directions:
 *  - SHORT side: an entry written with a short dynamic TTL is visible in the L1 for
 *    [5s, requestedTTL] — never below the 5s floor that mirrors hardMinTTL, never above
 *    what the caller asked for. It is visible in KV for >= 60s because the platform
 *    refuses less; that residual is documented in the report, not papered over.
 *  - LONG side: the namespace memory TTL (`content` 300s, `api` 30s, `collection`/`cors`
 *    300s — cache-config.ts:11-16) stays a CEILING, so a 3600s payload never lives
 *    longer in-process than the namespace allows (T5).
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test'
import {
  KV_MAX_EXPIRATION_TTL_SECONDS,
  KV_MIN_EXPIRATION_TTL_SECONDS,
  kvService,
} from '@/cache/kv.service'
import { CACHE_NAMESPACE } from '@/cache/cache-config'
import { resetMetrics } from '@/observability/metrics'

const KEY = 'v1:snapshot:ttlfloor:en:list'
const CONTENT_CEILING = 300 // cache-config.ts MEMORY_TTL_SECONDS.content (raised 60->300 with embedded-dynamicTTL cap)

let store: Map<string, string>
let getCalls: number
let puts: Array<{ key: string; expirationTtl: number | undefined }>
let kv: KVNamespace
let originalTime: number
let t0: number

beforeEach(() => {
  originalTime = Date.now()
  store = new Map()
  getCalls = 0
  puts = []
  kv = {
    async get(key: string) {
      getCalls += 1
      return store.get(key) ?? null
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      puts.push({ key, expirationTtl: options?.expirationTtl })
      store.set(key, value)
    },
    async delete(key: string) {
      store.delete(key)
    },
  } as unknown as KVNamespace
  kvService.__resetInMemorySnapshotCacheForTests()
  resetMetrics()
  t0 = Date.now()
  setSystemTime(t0)
})

afterEach(() => {
  setSystemTime(originalTime)
  kvService.__resetInMemorySnapshotCacheForTests()
})

interface Probe {
  value: unknown
  fromMemory: boolean
}

/** Advance the mocked clock by `seconds`, read back, and report whether the L1 answered. */
async function probeAfter(seconds: number): Promise<Probe> {
  setSystemTime(t0 + seconds * 1000)
  const before = getCalls
  const value = await kvService.getSnapshot(kv, KEY, undefined, CACHE_NAMESPACE.CONTENT)
  return { value, fromMemory: getCalls === before }
}

describe('the 60s TTL floor is a KV platform bound, not a policy knob', () => {
  it('exports the accepted expirationTtl range (T1)', () => {
    expect(KV_MIN_EXPIRATION_TTL_SECONDS).toBe(60)
    expect(KV_MAX_EXPIRATION_TTL_SECONDS).toBe(3600)
  })

  it('does not forward a sub-60 dynamic TTL to KV — the write still succeeds (T2)', async () => {
    // computeBoundedTTL's imminent-transition answer for a publish 20s away.
    await kvService.putSnapshot(kv, KEY, { hello: 'world' }, 5)

    expect(puts).toHaveLength(1)
    // Sending 5 would be a rejected write; 60 is the shortest KV accepts.
    expect(puts[0]?.expirationTtl).toBe(KV_MIN_EXPIRATION_TTL_SECONDS)
    expect(store.get(KEY)).toBe(JSON.stringify({ hello: 'world' }))
  })

  it('still caps an absurd TTL at the 3600s platform ceiling (T2b)', async () => {
    await kvService.putSnapshot(kv, KEY, { a: 1 }, 999_999)
    expect(puts[0]?.expirationTtl).toBe(KV_MAX_EXPIRATION_TTL_SECONDS)
  })
})

describe('the L1 mirror honors the caller TTL instead of inheriting the KV floor', () => {
  it('expires a 5s snapshot out of the L1 in ~5s, not 60s (T3 — RED pre-fix)', async () => {
    await kvService.putSnapshot(kv, KEY, { v: 1 }, 5)
    getCalls = 0

    // Pre-fix this probe returned the frozen value with 55s still to run on it, so the
    // isolate served a payload the scheduler had explicitly declared about to change.
    const r = await probeAfter(6)
    expect(r.fromMemory).toBe(false)
    // ...and the payload is still readable, straight from KV.
    expect(r.value).toEqual({ v: 1 })
  })

  it('keeps a short entry in the L1 for the documented 5s floor (T4)', async () => {
    await kvService.putSnapshot(kv, KEY, { v: 2 }, 1)
    getCalls = 0

    // MEMORY_SNAPSHOT_TTL_MIN_SECONDS mirrors computeBoundedTTL's hardMinTTL: below the
    // KV floor the isolate mirror is the only thing absorbing load, so it gets the same
    // 5s minimum rather than a sub-5s churn window.
    expect((await probeAfter(4)).fromMemory).toBe(true)
    expect(getCalls).toBe(0)
    expect((await probeAfter(6)).fromMemory).toBe(false)
    expect(getCalls).toBe(1)
  })

  it('leaves the namespace TTL as the ceiling for a long caller TTL (T5)', async () => {
    await kvService.putSnapshot(kv, KEY, { v: 3 }, 3600)
    getCalls = 0

    expect((await probeAfter(CONTENT_CEILING - 1)).fromMemory).toBe(true)
    expect((await probeAfter(CONTENT_CEILING + 1)).fromMemory).toBe(false)
  })

  it('falls back to the namespace ceiling for a non-finite TTL instead of a live-forever entry (T6)', async () => {
    await kvService.putSnapshot(kv, KEY, { v: 4 }, Number.NaN)
    getCalls = 0

    expect((await probeAfter(CONTENT_CEILING - 1)).fromMemory).toBe(true)
    expect((await probeAfter(CONTENT_CEILING + 1)).fromMemory).toBe(false)
  })
})
