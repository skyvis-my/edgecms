import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import { clearQueryCache, registerQueryClient } from './query-client'
import { ACTIVE_TENANT_STORAGE_KEY, setCurrentTenantSlug } from './tenant-storage'

// Mock better-auth so signOut() performs no network round-trip.
const mockAuthSignOut = vi.fn(async () => ({ data: { success: true }, error: null }))
vi.mock('better-auth/react', () => ({
  createAuthClient: () => ({
    signOut: mockAuthSignOut,
    getSession: async () => ({ data: null, error: null }),
  }),
}))

describe('query cache clearing', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
  })

  it('clearQueryCache drops all cached data of the registered client', () => {
    const queryClient = new QueryClient()
    registerQueryClient(queryClient)
    queryClient.setQueryData(['tenant', 'acme', 'collections'], [{ id: 'c1' }])

    clearQueryCache()

    expect(queryClient.getQueryData(['tenant', 'acme', 'collections'])).toBeUndefined()
  })

  it('tenant switch clears the query cache (no cross-tenant leakage)', async () => {
    // Importing eden-client installs the tenant-switch listener on window.
    await import('./eden-client')
    const queryClient = new QueryClient()
    registerQueryClient(queryClient)
    setCurrentTenantSlug('acme')
    queryClient.setQueryData(['tenant', 'acme', 'entries', 'list'], { data: ['secret-acme'] })

    setCurrentTenantSlug('globex')

    expect(queryClient.getQueryData(['tenant', 'acme', 'entries', 'list'])).toBeUndefined()
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })

  it('cross-tab tenant change (storage event) clears the query cache', async () => {
    await import('./eden-client')
    const queryClient = new QueryClient()
    registerQueryClient(queryClient)
    queryClient.setQueryData(['tenant', 'acme', 'assets'], [{ id: 'a1' }])

    window.dispatchEvent(
      new window.StorageEvent('storage', { key: ACTIVE_TENANT_STORAGE_KEY, newValue: 'globex' })
    )

    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })

  it('sign-out clears the query cache (no previous-user data after in-SPA navigation)', async () => {
    const { signOut } = await import('./auth-client')
    const queryClient = new QueryClient()
    registerQueryClient(queryClient)
    queryClient.setQueryData(['tenant', 'acme', 'entries', 'list'], { data: ['previous-user'] })

    await signOut()

    expect(mockAuthSignOut).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(['tenant', 'acme', 'entries', 'list'])).toBeUndefined()
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })
})