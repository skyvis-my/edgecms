import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { clearCachedSession, getSessionWithLocalCache, writeCachedSession, SESSION_CACHE_MAX_AGE_MS } from './session-fetch'

describe('getSessionWithLocalCache', () => {
  beforeEach(() => {
    clearCachedSession()
  })

  it('returns cached session without calling remote when local session is not expired', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    writeCachedSession({
      user: { id: 'u1', email: 'user@example.com' },
      session: { id: 's1', expiresAt },
    })

    const fetchSession = mock(async () => ({ data: null, error: null }))

    const result = await getSessionWithLocalCache(fetchSession)

    expect(fetchSession).not.toHaveBeenCalled()
    expect(result.data?.session.id).toBe('s1')
  })

  it('revalidates when the cached session is older than the max age', async () => {
    const nowSpy = spyOn(Date, 'now')
    const t0 = 1_000_000_000_000
    nowSpy.mockReturnValue(t0)
    try {
      writeCachedSession({
        user: { id: 'u1', email: 'user@example.com' },
        session: { id: 's1', expiresAt: new Date(t0 + 7 * 24 * 3600_000).toISOString() },
      })
      const fetchSession = mock(async () => ({
        data: {
          user: { id: 'u1', email: 'user@example.com', role: 'admin' },
          session: { id: 's1', expiresAt: new Date(t0 + 7 * 24 * 3600_000).toISOString() },
        },
        error: null,
      }))
      nowSpy.mockReturnValue(t0 + SESSION_CACHE_MAX_AGE_MS + 1)
      const result = await getSessionWithLocalCache(fetchSession)
      expect(fetchSession).toHaveBeenCalledTimes(1)
      expect((result.data?.user as { role?: string } | undefined)?.role).toBe('admin')
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('calls remote when local session is expired', async () => {
    const expiresAt = new Date(Date.now() - 60_000).toISOString()
    writeCachedSession({
      user: { id: 'u1', email: 'user@example.com' },
      session: { id: 's1', expiresAt },
    })

    const fetchSession = mock(async () => ({
      data: {
        user: { id: 'u2', email: 'next@example.com' },
        session: { id: 's2', expiresAt: new Date(Date.now() + 60_000).toISOString() },
      },
      error: null,
    }))

    const result = await getSessionWithLocalCache(fetchSession)

    expect(fetchSession).toHaveBeenCalledTimes(1)
    expect(result.data?.session.id).toBe('s2')
  })

  it('calls remote when forced (new login)', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    writeCachedSession({
      user: { id: 'u1', email: 'user@example.com' },
      session: { id: 's1', expiresAt },
    })

    const fetchSession = mock(async () => ({
      data: {
        user: { id: 'u1', email: 'user@example.com' },
        session: { id: 's1', expiresAt },
      },
      error: null,
    }))

    await getSessionWithLocalCache(fetchSession, { forceRefresh: true })

    expect(fetchSession).toHaveBeenCalledTimes(1)
  })

  it('does not require localStorage availability to cache sessions', async () => {
    const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('localStorage unavailable')
      },
    })

    try {
      const expiresAt = new Date(Date.now() + 60_000).toISOString()
      writeCachedSession({
        user: { id: 'u1', email: 'user@example.com' },
        session: { id: 's1', expiresAt },
      })

      const fetchSession = mock(async () => ({
        data: {
          user: { id: 'u2', email: 'next@example.com' },
          session: { id: 's2', expiresAt: new Date(Date.now() + 60_000).toISOString() },
        },
        error: null,
      }))

      const result = await getSessionWithLocalCache(fetchSession)
      expect(result.data?.session.id).toBe('s1')
      expect(fetchSession).not.toHaveBeenCalled()
    } finally {
      if (localStorageDescriptor) {
        Object.defineProperty(globalThis, 'localStorage', localStorageDescriptor)
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage')
      }
    }
  })
})
