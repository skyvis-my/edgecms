import { afterEach, describe, expect, it } from 'bun:test'
import * as rateLimit from '@/auth/rate-limit.middleware'

const { __resetRateLimitState, consumeRateLimitDistributed } = rateLimit

/**
 * Regression: nothing on the distributed path had a deadline. `readCounter`
 * (rate-limit.middleware.ts:468) is awaited inside `withKeyLock` (:431) with no
 * Promise.race/AbortSignal, so a KV promise that never settles parks that key
 * forever: the lock entry never reaches `done`, the prune at :213-219 skips it
 * (leak), and every later request for the same key queues behind it
 * unboundedly. Absence-proof: `AbortSignal|Promise.race|setTimeout|MAX_QUEUE`
 * over apps/api/src/auth returned one hit, inside a test.
 *
 * Namespace import so a missing export does not abort the file before the
 * behavioural RED evidence is produced.
 */
const WATCHDOG_MS = 3_000

async function settleIn<T>(promise: Promise<T>, ms = WATCHDOG_MS): Promise<T | 'TIMEOUT'> {
  let timer!: ReturnType<typeof setTimeout>
  const outcome = await Promise.race([
    promise,
    new Promise<'TIMEOUT'>((resolve) => {
      timer = setTimeout(() => resolve('TIMEOUT'), ms)
    }),
  ])
  clearTimeout(timer)
  return outcome
}

/** Never-settling KV: no timers left behind, so the runner can still exit. */
function hangingKv() {
  return {
    get: () => new Promise<string | null>(() => undefined),
    getWithMetadata: () => new Promise<{ value: string | null; cas: null }>(() => undefined),
    put: () => new Promise<void>(() => undefined),
  } as unknown as KVNamespace
}

/** Slow-but-successful KV: resolves well past the request-path deadline. */
function slowKv(delayMs = 900) {
  const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), delayMs))
  return {
    get: () => later<string | null>(null),
    getWithMetadata: () => later<{ value: string | null; metadata: null; cas: null }>({
      value: null,
      metadata: null,
      cas: null,
    }),
    put: () => later<void>(undefined),
  } as unknown as KVNamespace
}

function throwingKv(): KVNamespace {
  const boom = async (): Promise<never> => {
    throw new Error('kv unavailable')
  }
  return { get: boom, getWithMetadata: boom, put: boom } as unknown as KVNamespace
}

function healthyKv() {
  const state = new Map<string, string>()
  return {
    get: async (key: string) => state.get(key) ?? null,
    getWithMetadata: async (key: string) => ({
      value: state.get(key) ?? null,
      metadata: null,
      cas: null,
    }),
    put: async (key: string, value: string) => {
      state.set(key, value)
    },
  } as unknown as KVNamespace
}

afterEach(() => __resetRateLimitState())

describe('distributed rate limit KV deadline (D2)', () => {
  it('a hung KV read settles with the bounded degrade instead of parking the key', async () => {
    const outcome = await settleIn(
      consumeRateLimitDistributed('global:ip:203.0.113.5:POST:/api/auth', {
        kv: hangingKv(),
        now: 1000,
        windowMs: 60_000,
        limit: 30,
        failureMode: 'bounded',
      })
    )

    expect(outcome).not.toBe('TIMEOUT')
    // Same degrade the existing catch at :545 provides: fail-open BOUNDED
    // (limit / DEGRADED_LIMIT_DIVISOR = 15), not unlimited.
    expect(outcome).toEqual({ allowed: true, remaining: 14, resetAt: 61_000 })
  })

  it('a slow-not-throwing KV degrades exactly like a throwing one', async () => {
    const run = async (kv: KVNamespace) => {
      let allowed = 0
      for (let i = 0; i < 20; i++) {
        const outcome = await settleIn(
          consumeRateLimitDistributed('global:ip:203.0.113.50:POST:/api/auth', {
            kv,
            now: 1000,
            windowMs: 60_000,
            limit: 30,
            failureMode: 'bounded',
            kvTimeoutMs: 80,
          })
        )
        if (outcome !== 'TIMEOUT' && outcome.allowed) allowed += 1
      }
      return allowed
    }

    const slowAllowed = await run(slowKv())
    __resetRateLimitState()
    const throwingAllowed = await run(throwingKv())

    expect(slowAllowed).toBe(throwingAllowed)
    expect(slowAllowed).toBe(15)
  })

  it('does not leave the key parked for later healthy requests after a hang', async () => {
    const key = 'global:ip:203.0.113.6:POST:/api/auth'
    const hung = await settleIn(
      consumeRateLimitDistributed(key, {
        kv: hangingKv(),
        now: 1000,
        windowMs: 60_000,
        limit: 30,
        failureMode: 'bounded',
      })
    )
    expect(hung).not.toBe('TIMEOUT')

    const recovered = await settleIn(
      consumeRateLimitDistributed(key, {
        kv: healthyKv(),
        now: 2000,
        windowMs: 60_000,
        limit: 30,
        failureMode: 'bounded',
      })
    )
    // Pre-fix this is TIMEOUT: the never-settling read still owns the key lock,
    // so even a healthy backend cannot be reached for this key again.
    expect(recovered).not.toBe('TIMEOUT')
    // The degraded charge is preserved as the ledger high-water (1 of the KV
    // window), and the ceiling returns to the full limit once KV answers.
    expect(recovered).toEqual({ allowed: true, remaining: 28, resetAt: 61_000 })
  })

  it('bounds the waiter queue so a hang cannot serialise unbounded traffic behind one read', async () => {
    const kv = hangingKv()
    const started = Date.now()
    const outcomes = await Promise.all(
      Array.from({ length: 200 }, () =>
        settleIn(
          consumeRateLimitDistributed('global:ip:203.0.113.7:POST:/api/auth', {
            kv,
            now: 1000,
            windowMs: 60_000,
            limit: 30,
            failureMode: 'bounded',
            kvTimeoutMs: 80,
          })
        )
      )
    )
    const elapsed = Date.now() - started

    expect(outcomes.filter((o) => o === 'TIMEOUT').length).toBe(0)
    const allowed = outcomes.filter(
      (o) => o !== 'TIMEOUT' && (o as { allowed: boolean }).allowed
    ).length
    // Shed or degrade, but never hand out more than the bounded ceiling.
    expect(allowed).toBeLessThanOrEqual(15)
    // 200 requests must not serialise 200 x the KV deadline.
    expect(elapsed).toBeLessThan(WATCHDOG_MS)
  })

  it('a hung KV write cannot stall a request that awaits its persist inline', async () => {
    let reads = 0
    const kv = {
      get: async () => {
        reads += 1
        return null
      },
      put: () => new Promise<void>(() => undefined),
    } as unknown as KVNamespace

    // No `source`: the persist is awaited inline on the request path (:541).
    const outcome = await settleIn(
      consumeRateLimitDistributed('global:ip:203.0.113.8:POST:/api/auth', {
        kv,
        now: 1000,
        windowMs: 60_000,
        limit: 30,
        failureMode: 'bounded',
        kvTimeoutMs: 80,
      })
    )
    expect(outcome).not.toBe('TIMEOUT')
    expect(outcome).not.toBeUndefined()
    expect(reads).toBeGreaterThan(0)
  })

  it('keeps enforcing across timeouts: rejection does not consume and the ceiling holds', async () => {
    const kv = hangingKv()
    const key = 'global:ip:203.0.113.9:POST:/api/auth'
    let allowed = 0
    for (let i = 0; i < 20; i++) {
      const outcome = await settleIn(
        consumeRateLimitDistributed(key, {
          kv,
          now: 1000 + i * 100,
          windowMs: 60_000,
          limit: 30,
          failureMode: 'bounded',
          kvTimeoutMs: 80,
        })
      )
      expect(outcome).not.toBe('TIMEOUT')
      if (outcome !== 'TIMEOUT' && outcome.allowed) allowed += 1
    }
    expect(allowed).toBe(15)
  })
})
