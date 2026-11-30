import { afterEach, describe, expect, it } from 'bun:test'
import * as rateLimit from '@/auth/rate-limit.middleware'

const {
  __resetRateLimitState,
  consumeRateLimitDistributed,
  getRateLimitKey,
} = rateLimit

/**
 * Regression: with no `cf-connecting-ip` (worker self-fetch, service bindings,
 * wrangler dev, any non-proxied route) every anonymous visitor worldwide shared
 * one KV-backed bucket, so a single client could lock out all anonymous traffic.
 *
 * Namespace import on purpose: `resolveRateLimitClientIdentity` is the export the
 * fix adds, and a named import of a missing export aborts the whole file before
 * any assertion runs, hiding the behavioural RED evidence.
 */
afterEach(() => __resetRateLimitState())

function fakeKv() {
  const state = new Map<string, string>()
  return {
    get: async (key: string) => state.get(key) ?? null,
    put: async (key: string, value: string) => {
      state.set(key, value)
    },
  } as unknown as KVNamespace
}

describe('anonymous rate-limit client identity (D1)', () => {
  it('keys distinct anonymous clients apart when cf-connecting-ip is absent', () => {
    const a = getRateLimitKey('/api/public/posts', 'GET', undefined, undefined, undefined, '203.0.113.7')
    const b = getRateLimitKey('/api/public/posts', 'GET', undefined, undefined, undefined, '198.51.100.4')

    expect(a).not.toBe(b)
  })

  it('bounds attacker-controlled hints to a fixed fan-in instead of one bucket per guess', () => {
    const keys = new Set<string>()
    for (let i = 0; i < 5000; i++) {
      keys.add(
        getRateLimitKey('/api/public/posts', 'GET', undefined, undefined, undefined, `10.0.${i >> 8}.${i & 0xff}`)
      )
    }
    expect(keys.size).toBeGreaterThan(1)
    expect(keys.size).toBeLessThanOrEqual(256)
  })

  it('separates anonymous clients in enforcement, not just in the key string', async () => {
    const kv = fakeKv()
    const clientA = getRateLimitKey('/api/public/posts', 'GET', undefined, undefined, undefined, '203.0.113.7')
    const clientB = getRateLimitKey('/api/public/posts', 'GET', undefined, undefined, undefined, '198.51.100.4')

    const opts = { kv, now: 1000, windowMs: 60_000, limit: 2 }
    expect((await consumeRateLimitDistributed(clientA, opts)).allowed).toBe(true)
    expect((await consumeRateLimitDistributed(clientA, { ...opts, now: 1001 })).allowed).toBe(true)
    const thirdA = await consumeRateLimitDistributed(clientA, { ...opts, now: 1002 })
    expect(thirdA.allowed).toBe(false)

    // Pre-fix: clientB is denied because A and B are the same `anon:shared` bucket.
    const firstB = await consumeRateLimitDistributed(clientB, { ...opts, now: 1003 })
    expect(firstB.allowed).toBe(true)
  })

  it('prefers the edge-set cf-connecting-ip over the client-influenceable XFF', () => {
    const resolve = rateLimit.resolveRateLimitClientIdentity
    expect(typeof resolve).toBe('function')
    expect(resolve!(new Headers({
      'cf-connecting-ip': '203.0.113.9',
      'x-forwarded-for': '1.2.3.4, 5.6.7.8',
    }))).toEqual({ clientIp: '203.0.113.9' })
  })

  it('falls back to the last XFF hop as an untrusted hint and honours actor over both', () => {
    const resolve = rateLimit.resolveRateLimitClientIdentity
    expect(typeof resolve).toBe('function')

    const fromXff = resolve!(new Headers({ 'x-forwarded-for': '1.2.3.4, 9.9.9.9' }))
    expect(fromXff.clientHint).toBe('9.9.9.9')
    expect(fromXff.clientIp).toBeUndefined()

    expect(resolve!(new Headers())).toEqual({})

    const withActor = getRateLimitKey('/api/admin/entries', 'POST', 'u1', 'acme', '203.0.113.9', '1.2.3.4')
    expect(withActor).toBe('acme:user:u1:POST:/api/admin/entries')
  })
})
