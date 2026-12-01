import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  __resetAccessTokenCacheForTests,
  clearAccessTokens,
  ensureAccessToken,
  getCachedAccessToken,
} from './access-token'

// Mock better-auth so sign-in/signOut flows perform no network round-trip.
const mockAuthSignOut = vi.fn(async () => ({ data: { success: true }, error: null }))
const mockGetSession = vi.fn(async () => ({ data: null, error: null }))
vi.mock('better-auth/react', () => ({
  createAuthClient: () => ({
    signOut: mockAuthSignOut,
    getSession: () => mockGetSession(),
  }),
}))

/**
 * Round-8 lane-mu: the login and sign-out flows in auth-client must leave no
 * previous identity's bearer token reachable in the cache.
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

describe('auth-client access-token lifecycle', () => {
  beforeEach(() => {
    __resetAccessTokenCacheForTests()
    clearAccessTokens()
    localStorage.clear()
    window.dispatchEvent(new CustomEvent('edgecms:tenant-switch', { detail: { slug: null } }))
    vi.clearAllMocks()
    globalThis.fetch = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('refreshSessionAfterLogin drops the previous identity tokens', async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>
    fetchMock.mockResolvedValue(mintResponse('tok-A', futureExpiry()))
    await ensureAccessToken('acme')
    expect(getCachedAccessToken('acme')).toBe('tok-A')

    const { refreshSessionAfterLogin } = await import('./auth-client')
    await refreshSessionAfterLogin()

    // A fresh login must never inherit a prior user's token, so the cache is
    // cleared at the post-login choke point before any navigation prefetch.
    expect(getCachedAccessToken('acme')).toBeNull()
  })

  it('sign-out fences a late mint started before the sign-out completed', async () => {
    const gate = deferred<ReturnType<typeof mintResponse>>()
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockReturnValue(gate.promise)

    const { signOut } = await import('./auth-client')
    const mint = ensureAccessToken('acme')
    await signOut()

    gate.resolve(mintResponse('tok-A', futureExpiry()))
    await mint

    // The late resolution belongs to the signed-out identity: cache stays empty.
    expect(getCachedAccessToken('acme')).toBeNull()
  })
})
