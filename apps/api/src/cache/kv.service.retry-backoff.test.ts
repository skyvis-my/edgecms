import { describe, expect, it } from 'bun:test'

/**
 * RETRY BACKOFF — Workers KV accepts one write per key per second (platform
 * limits), so a retry issued microseconds after a failed write re-uses the
 * window that just rejected it and is near-guaranteed to fail again: the loop
 * burned all three attempts and threw, leaving the collection's snapshots
 * serving stale content until their TTL expired.
 *
 * The bug being pinned: `incrementVersion` retried with no delay at all.
 */
const stamp = Date.now()
const { kvService } = (await import(`./kv.service?iso=backoff&bypass=${stamp}`)) as {
  kvService: typeof import('./kv.service').kvService
}
const moduleDefault = (await import(`./kv.service?iso=backoff&bypass=${stamp}`)) as unknown as {
  VERSION_INCREMENT_RETRY_DELAYS_MS: readonly number[]
}

type Attempt = { at: number; withCas: boolean }

interface ThrottledKv {
  binding: KVNamespace
  attempts: Attempt[]
  okAfter: number
}

/**
 * Fake KV double that rejects the first `okAfter` writes to the version key, the
 * way a throttled namespace does: no cas metadata on the error, so the service
 * must treat it as a plain write failure and retry.
 */
function createThrottledKv(okAfter: number): ThrottledKv {
  const attempts: Attempt[] = []
  const binding = {
    get: async () => '4',
    getWithMetadata: async () => ({ value: '4', metadata: { cas: 'tok-4' } }),
    put: async (_key: string, _value: string, options?: { cas?: string | number }) => {
      attempts.push({ at: Date.now(), withCas: options?.cas !== undefined })
      if (attempts.length <= okAfter) {
        throw new Error('KV write throttled: too many writes to the same key')
      }
    },
  }
  return { binding: binding as unknown as KVNamespace, attempts, okAfter }
}

describe('incrementVersion retry backoff (KV same-key write limit)', () => {
  it('KB-1 waits between attempts instead of re-using the failed throttle window', async () => {
    const kv = createThrottledKv(2)
    const version = await kvService.incrementVersion(
      kv.binding,
      'articles',
      'en',
      undefined,
      { retryDelaysMs: [120, 120] }
    )

    expect(version).toBe(5)
    expect(kv.attempts.length).toBe(3)
    const firstGap = kv.attempts[1]!.at - kv.attempts[0]!.at
    const secondGap = kv.attempts[2]!.at - kv.attempts[1]!.at
    expect(firstGap).toBeGreaterThanOrEqual(100)
    expect(secondGap).toBeGreaterThanOrEqual(100)
  })

  it('KB-2 ships a default schedule that clears the one-write-per-second window', () => {
    expect(Array.isArray(moduleDefault.VERSION_INCREMENT_RETRY_DELAYS_MS)).toBe(true)
    for (const delay of moduleDefault.VERSION_INCREMENT_RETRY_DELAYS_MS) {
      expect(delay).toBeGreaterThanOrEqual(1_000)
    }
    expect(moduleDefault.VERSION_INCREMENT_RETRY_DELAYS_MS.length).toBeGreaterThanOrEqual(2)
  })

  it('KB-3 stays fast when the binding simply lacks CAS support', async () => {
    const attempts: Attempt[] = []
    const binding = {
      get: async () => '7',
      getWithMetadata: async () => ({ value: '7', metadata: { cas: 'tok-7' } }),
      put: async (_key: string, _value: string, options?: { cas?: string | number }) => {
        attempts.push({ at: Date.now(), withCas: options?.cas !== undefined })
        if (options?.cas !== undefined) {
          throw new Error('put options of type object could not be converted')
        }
      },
    } as unknown as KVNamespace

    const started = Date.now()
    const version = await kvService.incrementVersion(binding, 'articles', 'en', undefined, {
      retryDelaysMs: [500, 500],
    })

    expect(version).toBe(8)
    expect(attempts.length).toBe(2)
    // Capability discovery is not throttling: no backoff between the rejected
    // `cas` option and the plain retry, or every mock/partial binding pays 500ms.
    expect(attempts[0]!.withCas).toBe(true)
    expect(attempts[1]!.withCas).toBe(false)
    expect(Date.now() - started).toBeLessThan(400)
  })

  it('KB-4 still throws after the bounded schedule is exhausted', async () => {
    const kv = createThrottledKv(99)
    await expect(
      kvService.incrementVersion(kv.binding, 'articles', 'en', undefined, {
        retryDelaysMs: [20, 20],
      })
    ).rejects.toThrow(/throttled/)
    expect(kv.attempts.length).toBe(3)
  })
})
