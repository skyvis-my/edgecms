import { afterEach, describe, expect, it } from 'bun:test'
import {
  __resetRateLimitState,
  consumeRateLimitDistributed,
  getRateLimitPolicy,
} from './rate-limit.middleware'

/**
 * Fake KV with Cloudflare's compare-and-swap semantics:
 * - `getWithMetadata` returns the current `cas` token alongside the value.
 * - `put` with a `cas` option succeeds only if the token still matches the
 *   latest write (returns false otherwise); without `cas` it is a blind write.
 * - `pauseNextPuts(n)` makes the next n writes hang until `releasePaused()`,
 *   which is how a "late write from a stale reader" is interleaved.
 */
function createCasKV() {
  const store = new Map<string, { value: string; cas: string }>()
  const successfulWrites: Array<{ key: string; count: number }> = []
  const calls = { get: 0, getWithMetadata: 0, put: 0, casRejected: 0 }
  const paused: Array<() => void> = []
  let pauseCount = 0
  let seq = 0

  const kv = {
    get: async (key: string) => {
      calls.get += 1
      return store.get(key)?.value ?? null
    },
    getWithMetadata: async (key: string) => {
      calls.getWithMetadata += 1
      const entry = store.get(key)
      return entry
        ? { value: entry.value, metadata: null, cas: entry.cas }
        : { value: null, metadata: null, cas: null }
    },
    put: async (key: string, value: string, options?: { cas?: string | null }) => {
      calls.put += 1
      // Real CAS is evaluated when the write is APPLIED at the storage layer,
      // so the pause (in-flight simulation) happens before the token check.
      if (pauseCount > 0) {
        pauseCount -= 1
        await new Promise<void>((resolve) => paused.push(resolve))
      }
      if (options && Object.prototype.hasOwnProperty.call(options, 'cas')) {
        const latestToken = store.get(key)?.cas ?? null
        if (options.cas !== latestToken) {
          calls.casRejected += 1
          return false
        }
      }
      seq += 1
      const parsed = JSON.parse(value) as { count?: number }
      successfulWrites.push({ key, count: typeof parsed.count === 'number' ? parsed.count : 0 })
      store.set(key, { value, cas: `cas-${seq}` })
      return true
    },
  } as unknown as KVNamespace

  return {
    kv,
    calls,
    successfulWrites,
    seed(key: string, count: number, resetAt: number) {
      seq += 1
      store.set(key, { value: JSON.stringify({ count, resetAt }), cas: `cas-${seq}` })
    },
    persistedCount(key: string): number | null {
      const entry = store.get(key)
      if (!entry) return null
      const parsed = JSON.parse(entry.value) as { count?: number }
      return typeof parsed.count === 'number' ? parsed.count : null
    },
    pauseNextPuts(n: number) {
      pauseCount = n
    },
    releasePaused() {
      while (paused.length > 0) {
        paused.shift()!()
      }
    },
  }
}

const KV_PREFIX = 'rate-limit:'

afterEach(() => __resetRateLimitState())

describe('distributed rate limit: concurrent first-requests (core defect regression)', () => {
  it('caps a burst of 5 concurrent cold requests at limit=3 (3 allowed, 2 denied)', async () => {
    const { kv } = createCasKV()
    const key = 'global:ip:203.0.113.9:POST:/api/auth'

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        consumeRateLimitDistributed(key, { kv, now: 1000, windowMs: 60_000, limit: 3 })
      )
    )

    const allowed = results.filter((r) => r.allowed).length
    // Pre-fix this is 5: every concurrent request reads the same cold KV
    // state and writes existingCount + 1, so the ceiling is never reached.
    expect(allowed).toBe(3)
    expect(results.filter((r) => !r.allowed).length).toBe(2)
  })

  it('charges a multi-unit cost atomically (MCP batch: 3 concurrent cost=2 vs limit=5 => 2 allowed)', async () => {
    const { kv } = createCasKV()
    const key = 'global:user:u-mcp:POST:/api/mcp'

    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        consumeRateLimitDistributed(key, {
          kv,
          now: 1000,
          windowMs: 60_000,
          limit: 5,
          cost: 2,
        })
      )
    )

    expect(results.filter((r) => r.allowed).length).toBe(2)
  })
})

describe('distributed rate limit: persisted count never regresses (defect 2 regression)', () => {
  it('a late write from a stale reader cannot lower an already-persisted higher count', async () => {
    const { kv, seed, persistedCount, successfulWrites, calls, pauseNextPuts, releasePaused } =
      createCasKV()
    const key = 'global:ip:203.0.113.9:POST:/api/auth'
    const kvKey = `${KV_PREFIX}${key}`
    const windowMs = 600_000
    seed(kvKey, 5, 9_000_000) // live window, count=5

    // Request A: reads count=5, decides 6, and its write is held in flight.
    pauseNextPuts(1)
    const promiseA = consumeRateLimitDistributed(key, {
      kv,
      now: 1000,
      windowMs,
      limit: 10,
    })
    // Let A get past its read and into the held write.
    await new Promise((resolve) => setTimeout(resolve, 0))

    // (KV write coalescing is 5s: B/C are spaced 6s apart so each persists.)
    // Requests B and C observe A's decision via the merged local bucket even
    // though A's distributed write has not landed, and persist 7 and 8.
    const b = await consumeRateLimitDistributed(key, { kv, now: 7000, windowMs, limit: 10 })
    const c = await consumeRateLimitDistributed(key, { kv, now: 13000, windowMs, limit: 10 })
    expect(b.allowed).toBe(true)
    expect(b.remaining).toBe(3) // count 7 of 10
    expect(c.allowed).toBe(true)
    expect(c.remaining).toBe(2) // count 8 of 10
    expect(persistedCount(kvKey)).toBe(8)

    // A's stale write lands late. With CAS it must be rejected (its token is
    // from before B/C wrote) and merged back to >= 8, never to 6.
    releasePaused()
    await promiseA
    expect(persistedCount(kvKey)).toBeGreaterThanOrEqual(8)

    // Every write that actually landed must be non-decreasing: a stored
    // counter that goes down is a limiter bypass, not a bug detail.
    const writeCounts = successfulWrites.map((w) => w.count)
    for (let i = 1; i < writeCounts.length; i++) {
      const prev = writeCounts[i - 1] ?? 0
      const current = writeCounts[i] ?? 0
      expect(current).toBeGreaterThanOrEqual(prev)
    }
    expect(calls.casRejected).toBeGreaterThanOrEqual(1)

    // Behavioral consequence: D must see the true count (8/10), not a
    // regressed one. remaining=1 proves no stale write lowered the ledger.
    const d = await consumeRateLimitDistributed(key, { kv, now: 19000, windowMs, limit: 10 })
    expect(d.allowed).toBe(true)
    expect(d.remaining).toBe(1)
  })
})

describe('distributed rate limit: failure policy split (defect: silent fail-open)', () => {
  function createThrowingKV() {
    const boom = async () => {
      throw new Error('kv backend unavailable')
    }
    return {
      get: boom,
      getWithMetadata: boom,
      put: boom,
    } as unknown as KVNamespace
  }

  it('auth policy is classified bounded-failure and its key is inferred sensitive', () => {
    expect(getRateLimitPolicy('/api/auth/sign-in/email', 'POST').failureMode).toBe('bounded')
    expect(getRateLimitPolicy('/api/csrf', 'GET').failureMode).toBe('bounded')
    expect(getRateLimitPolicy('/api/mcp', 'POST').failureMode).toBe('bounded')
    expect(getRateLimitPolicy('/api/health', 'GET').failureMode ?? 'open').toBe('open')
    expect(getRateLimitPolicy('/api/admin/entries', 'POST').failureMode ?? 'open').toBe('open')
  })

  it('auth-sensitive key degrades BOUNDED (not unlimited): 20 attempts at limit=30 allow at most the degraded ceiling', async () => {
    const kv = createThrowingKV()
    const authKey = 'global:ip:203.0.113.9:POST:/api/auth'
    const policy = getRateLimitPolicy('/api/auth/login', 'POST')

    let allowed = 0
    for (let i = 0; i < 20; i++) {
      const result = await consumeRateLimitDistributed(authKey, {
        kv,
        now: 1000 + i * 100,
        windowMs: policy.windowMs,
        limit: policy.limit,
      })
      if (result.allowed) allowed += 1
    }

    // Pre-fix this is 20: the catch silently failed open at the FULL limit
    // with no log/metric, so a KV hiccup never throttled a brute-force run
    // within each isolate. Fail-bounded halves the per-isolate ceiling.
    expect(allowed).toBe(15)
  })

  it('generic key still degrades OPEN when the distributed backend throws', async () => {
    const kv = createThrowingKV()
    const genericKey = 'global:anon:shared:GET:/api/health'
    const policy = getRateLimitPolicy('/api/health', 'GET')

    let blocked = 0
    for (let i = 0; i < 20; i++) {
      const result = await consumeRateLimitDistributed(genericKey, {
        kv,
        now: 1000 + i * 100,
        windowMs: policy.windowMs,
        limit: policy.limit,
      })
      if (!result.allowed) blocked += 1
    }
    // A KV outage must not take down generic traffic.
    expect(blocked).toBe(0)
  })
})
