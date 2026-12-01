import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  __resetAccessTokenCacheForTests,
  ensureAccessToken,
  getCachedAccessToken,
} from './access-token'
import { edenGet } from './eden-client'
import { ApiClientError } from './api-error'

/**
 * Round-8 lane-mu: a merely-expired (or otherwise JWT-invalid) access token
 * must not hard-sign the user out. The client must drop the poisoned token,
 * retry cookie-only once, and only surface genuine session 401s upward.
 */

function mintResponse(token: string, expiresAt: string) {
  return {
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue({ success: true, data: { token, expiresAt } }),
  }
}

function envelopeResult(payload: unknown) {
  return {
    ok: true,
    status: 200,
    text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
  }
}

function unauthorizedEnvelope(code: string, message: string) {
  return {
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    text: vi
      .fn()
      .mockResolvedValue(JSON.stringify({ success: false, error: { code, message } })),
  }
}

const futureExpiry = () => new Date(Date.now() + 10 * 60_000).toISOString()

describe('eden-client JWT-class 401 handling', () => {
  beforeEach(() => {
    __resetAccessTokenCacheForTests()
    localStorage.clear()
    window.dispatchEvent(new CustomEvent('edgecms:tenant-switch', { detail: { slug: null } }))
    document.cookie = 'csrf_token=; max-age=0; path=/'
    globalThis.fetch = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function primeToken(fetchMock: ReturnType<typeof vi.fn>, token: string) {
    localStorage.setItem('edgecms:active-tenant', 'acme')
    fetchMock.mockResolvedValueOnce(mintResponse(token, futureExpiry()))
    await ensureAccessToken('acme')
    fetchMock.mockClear()
  }

  it('retries a JWT_INVALID 401 cookie-only and resolves without surfacing 401', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    await primeToken(fetchMock, 'tok-expired')

    fetchMock.mockResolvedValueOnce(unauthorizedEnvelope('JWT_INVALID', 'JWT expired'))
    fetchMock.mockResolvedValueOnce(envelopeResult({ success: true, data: [] }))

    const result = await edenGet<unknown[]>('/admin/webhooks')

    expect(result).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Retry must be cookie-only: no Authorization header on the second call.
    const retryInit = fetchMock.mock.calls[1]?.[1] as RequestInit
    const retryHeaders = retryInit.headers as Record<string, string>
    expect(retryHeaders['Authorization']).toBeUndefined()

    // The poisoned token must be dropped from the cache.
    expect(getCachedAccessToken('acme')).toBeNull()
  })

  it('retries a JWT_REQUIRED 401 cookie-only when a bearer was sent', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    await primeToken(fetchMock, 'tok-bad-scope')

    fetchMock.mockResolvedValueOnce(unauthorizedEnvelope('JWT_REQUIRED', 'Missing bearer token'))
    fetchMock.mockResolvedValueOnce(envelopeResult({ success: true, data: [] }))

    const result = await edenGet<unknown[]>('/admin/webhooks')

    expect(result).toEqual([])
    const retryInit = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1] as RequestInit
    const retryHeaders = retryInit.headers as Record<string, string>
    expect(retryHeaders['Authorization']).toBeUndefined()
  })

  it('bounds JWT-class retries to exactly one per request', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    await primeToken(fetchMock, 'tok-expired')

    fetchMock.mockResolvedValue(unauthorizedEnvelope('JWT_INVALID', 'JWT expired'))

    await expect(edenGet('/admin/webhooks')).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 401,
      code: 'JWT_INVALID',
    })
    // Initial request + one cookie-only retry, never a third fetch.
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry a JWT_REQUIRED 401 when no bearer was attached', async () => {
    localStorage.setItem('edgecms:active-tenant', 'acme')
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValue(unauthorizedEnvelope('JWT_REQUIRED', 'Missing bearer token'))

    await expect(edenGet('/admin/webhooks')).rejects.toMatchObject({
      status: 401,
      code: 'JWT_REQUIRED',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('still surfaces session-level UNAUTHORIZED 401s upward (session expiry stays reachable)', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    await primeToken(fetchMock, 'tok-any')

    fetchMock.mockResolvedValue(unauthorizedEnvelope('UNAUTHORIZED', 'Authentication required'))

    await expect(edenGet('/admin/webhooks')).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 401,
      code: 'UNAUTHORIZED',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('token-class 401 predicate (main.tsx session-expiry gate)', () => {
  it('classifies JWT-class and stale-token 401s as token errors, not session expiry', async () => {
    const { isAccessTokenClassError } = await import('./eden-client')

    expect(
      isAccessTokenClassError(new ApiClientError({ status: 401, code: 'JWT_INVALID' }))
    ).toBe(true)
    expect(
      isAccessTokenClassError(new ApiClientError({ status: 401, code: 'JWT_REQUIRED' }))
    ).toBe(true)
    expect(
      isAccessTokenClassError(new ApiClientError({ status: 401, code: 'TOKEN_STALE' }))
    ).toBe(true)
    expect(
      isAccessTokenClassError(new ApiClientError({ status: 401, code: 'UNAUTHORIZED' }))
    ).toBe(false)
    expect(
      isAccessTokenClassError(new ApiClientError({ status: 403, code: 'JWT_INVALID' }))
    ).toBe(false)
    expect(isAccessTokenClassError(new Error('boom'))).toBe(false)
  })
})
