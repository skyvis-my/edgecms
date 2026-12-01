import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  __resetAccessTokenCacheForTests,
  clearAccessTokens,
  ensureAccessToken,
  getCachedAccessToken,
} from './access-token'

/**
 * Round-8 lane-mu: cache invalidation must be authoritative over in-flight
 * mints. A mint started while user A's cookie was valid must never populate
 * the cache after a sign-out / tenant-switch cleared it.
 */

function mintResponse(token: string, expiresAt: string) {
  return {
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue({ success: true, data: { token, expiresAt } }),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const futureExpiry = () => new Date(Date.now() + 10 * 60_000).toISOString()

describe('access-token generation fencing (in-flight mint vs sign-out)', () => {
  beforeEach(() => {
    __resetAccessTokenCacheForTests()
    localStorage.clear()
    window.dispatchEvent(new CustomEvent('edgecms:tenant-switch', { detail: { slug: null } }))
    globalThis.fetch = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('drops an in-flight mint that resolves after a full clearAccessTokens()', async () => {
    const gate = deferred<ReturnType<typeof mintResponse>>()
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockReturnValue(gate.promise)

    const mint = ensureAccessToken('acme')
    // Sign-out (or tenant switch) happens while the mint is in flight.
    clearAccessTokens()
    gate.resolve(mintResponse('tok-A', futureExpiry()))
    await mint

    // The pre-clear token must NOT be resurrected into the cache.
    expect(getCachedAccessToken('acme')).toBeNull()
  })

  it('drops only the cleared scope in-flight mint; other tenants still cache', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    const gateAcme = deferred<ReturnType<typeof mintResponse>>()
    const gateGlobex = deferred<ReturnType<typeof mintResponse>>()
    fetchMock.mockImplementation((url: unknown) =>
      String(url).includes('tenant=acme') ? gateAcme.promise : gateGlobex.promise
    )

    const mintAcme = ensureAccessToken('acme')
    const mintGlobex = ensureAccessToken('globex')
    clearAccessTokens('acme')
    gateAcme.resolve(mintResponse('tok-A', futureExpiry()))
    gateGlobex.resolve(mintResponse('tok-G', futureExpiry()))
    await Promise.all([mintAcme, mintGlobex])

    expect(getCachedAccessToken('acme')).toBeNull()
    expect(getCachedAccessToken('globex')).toBe('tok-G')
  })

  it('re-mints after a clear instead of reusing the fenced pending mint', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    const gate1 = deferred<ReturnType<typeof mintResponse>>()
    fetchMock.mockReturnValueOnce(gate1.promise)

    const stale = ensureAccessToken('acme')
    clearAccessTokens()

    fetchMock.mockResolvedValueOnce(mintResponse('tok-2', futureExpiry()))
    const fresh = await ensureAccessToken('acme')
    expect(fresh).toBe('tok-2')

    gate1.resolve(mintResponse('tok-1', futureExpiry()))
    await expect(stale).resolves.toBeNull()
    expect(getCachedAccessToken('acme')).toBe('tok-2')
  })
})
