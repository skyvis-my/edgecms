import { afterEach, describe, expect, it } from 'bun:test'
import {
  __resetRateLimitState,
  consumeRateLimitDistributed,
  getRateLimitPolicy,
} from './rate-limit.middleware'

function createCountingKV() {
  const state = new Map<string, string>()
  const calls = { get: 0, put: 0 }
  const kv = {
    get: async (key: string) => {
      calls.get += 1
      return state.get(key) ?? null
    },
    put: async (key: string, value: string) => {
      calls.put += 1
      state.set(key, value)
    },
  } as unknown as KVNamespace
  return { kv, calls }
}

afterEach(() => __resetRateLimitState())

describe('MCP rate limit policy (regression)', () => {
  it('applies an AI-command-comparable policy to /api/mcp instead of the default', () => {
    expect(getRateLimitPolicy('/api/mcp', 'POST')).toEqual({
      windowMs: 60_000,
      limit: 20,
      failureMode: 'bounded',
    })
    expect(getRateLimitPolicy('/api/mcp', 'GET').limit).toBe(20)
    expect(getRateLimitPolicy('/api/mcp/tools', 'POST').limit).toBe(20)
    expect(getRateLimitPolicy('/api/admin/ai/command', 'POST')).toEqual(
      getRateLimitPolicy('/api/mcp', 'POST')
    )
  })
})

describe('short-TTL L1 memory bucket for safe public paths (regression)', () => {
  it('skips the blocking KV get while the KV-synced bucket is fresh', async () => {
    const { kv, calls } = createCountingKV()
    const key = 'global:ip:1.2.3.4:GET:/api/public'
    const opts = { kv, windowMs: 60_000, limit: 100, l1TtlMs: 5_000 }

    const first = await consumeRateLimitDistributed(key, { ...opts, now: 1_000 })
    expect(first.allowed).toBe(true)
    expect(calls.get).toBe(1)

    const second = await consumeRateLimitDistributed(key, { ...opts, now: 2_000 })
    expect(second.allowed).toBe(true)
    expect(second.remaining).toBe(98)
    expect(calls.get).toBe(1) // served from L1, no blocking KV get

    // After the L1 TTL expires, re-sync from KV.
    const third = await consumeRateLimitDistributed(key, { ...opts, now: 7_000 })
    expect(third.allowed).toBe(true)
    expect(calls.get).toBe(2)
  })

  it('enforces the limit from L1 without per-request KV gets', async () => {
    const { kv, calls } = createCountingKV()
    const key = 'global:ip:1.2.3.4:GET:/api/public'
    const opts = { kv, windowMs: 60_000, limit: 2, l1TtlMs: 5_000 }

    await consumeRateLimitDistributed(key, { ...opts, now: 1_000 })
    const second = await consumeRateLimitDistributed(key, { ...opts, now: 1_500 })
    const third = await consumeRateLimitDistributed(key, { ...opts, now: 2_000 })

    expect(second.allowed).toBe(true)
    expect(third.allowed).toBe(false)
    // One blocking read for the cold sync, plus exactly one DETACHED merge
    // read for the boundary (limit-reaching) persist so other isolates learn
    // the ceiling promptly. Non-boundary L1 increments never read.
    expect(calls.get).toBe(2)
  })

  it('keeps distributed KV limiting for unsafe methods (no l1TtlMs)', async () => {
    const { kv, calls } = createCountingKV()
    const key = 'global:user:u1:POST:/api/admin'
    const opts = { kv, windowMs: 60_000, limit: 100 }

    await consumeRateLimitDistributed(key, { ...opts, now: 1_000 })
    await consumeRateLimitDistributed(key, { ...opts, now: 1_500 })
    await consumeRateLimitDistributed(key, { ...opts, now: 2_000 })

    expect(calls.get).toBe(3)
  })

  it('falls back to KV when the window rolled over even inside the L1 TTL', async () => {
    const { kv, calls } = createCountingKV()
    const key = 'global:ip:1.2.3.4:GET:/api/public'
    const opts = { kv, windowMs: 1_000, limit: 100, l1TtlMs: 5_000 }

    await consumeRateLimitDistributed(key, { ...opts, now: 1_000 })
    const rollover = await consumeRateLimitDistributed(key, { ...opts, now: 2_500 })

    expect(rollover.allowed).toBe(true)
    expect(rollover.remaining).toBe(99)
    expect(calls.get).toBe(2)
  })
})

it('persists a short remaining window with a KV-supported TTL and preserves its reset time', async () => {
  const now = Date.now() - 5_000
  const writes: Array<{ state: unknown; expirationTtl: number }> = []
  const kv = {
    get: async () => null,
    put: async (_key: string, value: string, options: { expirationTtl: number }) => {
      if (options.expirationTtl < 60) throw new Error('KV expirationTtl must be at least 60')
      writes.push({ state: JSON.parse(value), expirationTtl: options.expirationTtl })
    },
  } as unknown as KVNamespace

  await consumeRateLimitDistributed('global:user:u1:POST:/api/admin', { kv, now })

  expect(writes).toEqual([{ state: { count: 1, resetAt: now + 60_000 }, expirationTtl: 60 }])
})
