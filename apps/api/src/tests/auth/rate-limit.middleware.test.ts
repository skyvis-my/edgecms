import { afterEach, describe, expect, it } from 'bun:test'
import {
  __resetRateLimitState,
  consumeRateLimit,
  getRateLimitKey,
} from '../../auth/rate-limit.middleware'

describe('rate limit middleware', () => {
  afterEach(() => __resetRateLimitState())

  it('limits requests per actor/tenant/path window', () => {
    const key = getRateLimitKey('/api/admin/commands', 'u1', 'tenant-a')

    const first = consumeRateLimit(key, 1000, 10_000, 2)
    const second = consumeRateLimit(key, 1001, 10_000, 2)
    const third = consumeRateLimit(key, 1002, 10_000, 2)

    expect(first.allowed).toBe(true)
    expect(second.allowed).toBe(true)
    expect(third.allowed).toBe(false)
  })
})
