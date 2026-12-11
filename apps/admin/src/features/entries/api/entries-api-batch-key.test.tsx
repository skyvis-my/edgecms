import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

const edenGet = vi.fn()
const mutateAsync = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet,
  edenPost: vi.fn(),
  edenPut: vi.fn(),
  edenDelete: vi.fn(),
  edenPostForTenant: vi.fn(),
  edenPostMultipart: vi.fn(),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useExecuteCommand: () => ({ mutateAsync }),
  useDryRunCommand: () => ({ mutateAsync: vi.fn() }),
}))

// Same cache-busted specifier trick as entries-api.test.tsx: other suites mock
// the whole './api/entries-api' module and vi.mock leaks across files.
const importEntriesApi = () => import(`./entries-api?batch=${Date.now()}`)

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper, queryClient }
}

describe('useEntriesByIds canonical batch key', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    edenGet.mockImplementation(async () => [])
  })

  it('uses one cache entry for the same id set regardless of order', async () => {
    const { useEntriesByIds } = await importEntriesApi()
    const { wrapper, queryClient } = createWrapper()

    const first = renderHook(() => useEntriesByIds(['e-2', 'e-1']), { wrapper })
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true))

    const second = renderHook(() => useEntriesByIds(['e-1', 'e-2']), { wrapper })
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true))

    const batchQueries = queryClient
      .getQueryCache()
      .getAll()
      .filter((query) => JSON.stringify(query.queryKey).includes('batch'))
    expect(batchQueries.length).toBe(1)
  })

  it('uses one cache entry for an id set with duplicate ids', async () => {
    const { useEntriesByIds } = await importEntriesApi()
    const { wrapper, queryClient } = createWrapper()

    const deduped = renderHook(() => useEntriesByIds(['e-1', 'e-2']), { wrapper })
    await waitFor(() => expect(deduped.result.current.isSuccess).toBe(true))

    const duplicated = renderHook(() => useEntriesByIds(['e-2', 'e-1', 'e-2']), { wrapper })
    await waitFor(() => expect(duplicated.result.current.isSuccess).toBe(true))

    const batchQueries = queryClient
      .getQueryCache()
      .getAll()
      .filter((query) => JSON.stringify(query.queryKey).includes('batch'))
    expect(batchQueries.length).toBe(1)

    // The canonical id list is what reaches the server, so duplicates must not
    // be forwarded as extra ids either.
    expect(edenGet).toHaveBeenCalledWith('/admin/entries/batch?ids=e-1,e-2', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('scopes the batch cache key to the active tenant', async () => {
    const { useEntriesByIds } = await importEntriesApi()
    const { wrapper, queryClient } = createWrapper()

    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    const acme = renderHook(() => useEntriesByIds(['e-1']), { wrapper })
    await waitFor(() => expect(acme.result.current.isSuccess).toBe(true))

    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')
    const beta = renderHook(() => useEntriesByIds(['e-1']), { wrapper })
    await waitFor(() => expect(beta.result.current.isSuccess).toBe(true))

    const batchQueries = queryClient
      .getQueryCache()
      .getAll()
      .filter((query) => JSON.stringify(query.queryKey).includes('batch'))
    expect(batchQueries.length).toBe(2)
    expect(batchQueries.every((query) => query.queryKey[0] === 'tenant')).toBe(true)
    expect(batchQueries.map((query) => query.queryKey[1]).sort()).toEqual(['acme', 'beta'])
    // Each tenant scope fetched independently instead of reading the other's cache.
    expect(edenGet).toHaveBeenCalledTimes(2)
  })
})
