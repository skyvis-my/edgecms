import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { setCurrentTenantSlug } from '@/lib/tenant-storage'
import type { ReactNode } from 'react'
import {
  collectionsKeys,
  useCollection,
  useCollectionByIdentifier,
  useCollections,
  useCreateCollection,
  useDeleteCollection,
  useUpdateCollection,
  type CollectionDefinition,
} from './collections-api'

const mockEdenGet = vi.fn()
const mockEdenPost = vi.fn()
const mockEdenPostForTenant = vi.fn()
const mockEdenPut = vi.fn()
const mockEdenDelete = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet: (...args: unknown[]) => mockEdenGet(...args),
  edenPost: (...args: unknown[]) => mockEdenPost(...args),
  edenPostForTenant: (...args: unknown[]) => mockEdenPostForTenant(...args),
  edenPut: (...args: unknown[]) => mockEdenPut(...args),
  edenDelete: (...args: unknown[]) => mockEdenDelete(...args),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper, queryClient }
}

const sampleCollection: CollectionDefinition = {
  id: 'col-1',
  name: 'Articles',
  slug: 'articles',
  singleton: false,
  fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
  defaultLocale: 'en',
  supportedLocales: ['en', 'fr'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

describe('collections-api', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setCurrentTenantSlug(null)
  })

  describe('collectionsKeys', () => {
    it('produces tenant-scoped keys', () => {
      expect(collectionsKeys.root).toEqual(['collections'])
      expect(collectionsKeys.all('acme')).toEqual(['collections', 'acme'])
      expect(collectionsKeys.all(null)).toEqual(['collections', null])
      expect(collectionsKeys.detail('acme', 'c1')).toEqual(['collections', 'acme', 'c1'])
      expect(collectionsKeys.byIdentifier('acme', 'articles')).toEqual([
        'collections',
        'acme',
        'articles',
        'by-identifier',
      ])
      expect(collectionsKeys.detail('globex', 'c1')).not.toEqual(
        collectionsKeys.detail('acme', 'c1')
      )
    })
  })

  describe('useCollections', () => {
    it('fetches collections list pinned to the active tenant', async () => {
      setCurrentTenantSlug('acme')
      mockEdenGet.mockResolvedValueOnce([sampleCollection])
      const { wrapper } = createWrapper()
      const { result } = renderHook(() => useCollections(), { wrapper })

      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual([sampleCollection])
      expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections', {
        signal: expect.any(AbortSignal),
        tenantSlug: 'acme',
      })
    })

    it('shares one in-flight list request with the identifier fallback', async () => {
      setCurrentTenantSlug('acme')
      const listRequest = deferred<CollectionDefinition[]>()
      mockEdenGet.mockImplementation((path: string) =>
        path === '/admin/collections' ? listRequest.promise : Promise.reject(new Error('Not found'))
      )
      const { wrapper } = createWrapper()
      const byIdHook = renderHook(() => useCollectionByIdentifier('articles'), { wrapper })

      await waitFor(() =>
        expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections', {
          signal: expect.any(AbortSignal),
          tenantSlug: 'acme',
        })
      )
      const listHook = renderHook(() => useCollections(), { wrapper })
      await act(async () => {})
      expect(
        mockEdenGet.mock.calls.filter(([path]) => path === '/admin/collections')
      ).toHaveLength(1)

      listRequest.resolve([sampleCollection])
      await waitFor(() => expect(byIdHook.result.current.isSuccess).toBe(true))
      await waitFor(() => expect(listHook.result.current.isSuccess).toBe(true))
      expect(byIdHook.result.current.data).toEqual(sampleCollection)
      expect(listHook.result.current.data).toEqual([sampleCollection])
      expect(
        mockEdenGet.mock.calls.filter(([path]) => path === '/admin/collections')
      ).toHaveLength(1)
    })

    it('does not mix tenants when the tenant switches mid-request with matching collection IDs', async () => {
      setCurrentTenantSlug('acme')
      const globexCollection: CollectionDefinition = {
        ...sampleCollection,
        name: 'Globex Articles',
      }
      const acmeRequest = deferred<CollectionDefinition[]>()
      mockEdenGet.mockImplementation(
        (_path: string, options?: { tenantSlug?: string | null }) =>
          options?.tenantSlug === 'acme' ? acmeRequest.promise : Promise.resolve([globexCollection])
      )
      const { wrapper, queryClient } = createWrapper()
      const { result } = renderHook(() => useCollections(), { wrapper })

      await waitFor(() =>
        expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections', {
          signal: expect.any(AbortSignal),
          tenantSlug: 'acme',
        })
      )

      act(() => {
        setCurrentTenantSlug('globex')
      })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual([globexCollection])
      expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections', {
        signal: expect.any(AbortSignal),
        tenantSlug: 'globex',
      })

      acmeRequest.resolve([sampleCollection])
      await act(async () => {})
      expect(result.current.data).toEqual([globexCollection])
      expect(queryClient.getQueryData(collectionsKeys.all('globex'))).toEqual([globexCollection])
    })

    it('aborts the list request signal on unmount', async () => {
      const listRequest = deferred<CollectionDefinition[]>()
      mockEdenGet.mockImplementation(() => listRequest.promise)
      const { wrapper } = createWrapper()
      const { unmount } = renderHook(() => useCollections(), { wrapper })

      await waitFor(() => expect(mockEdenGet).toHaveBeenCalled())
      const signal = mockEdenGet.mock.calls[0][1].signal as AbortSignal
      unmount()
      expect(signal.aborted).toBe(true)
      listRequest.resolve([sampleCollection])
    })

    it('does not run query when disabled', () => {
      const { wrapper } = createWrapper()
      renderHook(() => useCollections({ enabled: false }), { wrapper })

      expect(mockEdenGet).not.toHaveBeenCalled()
    })
  })

  describe('useCollection', () => {
    it('fetches a single collection by ID pinned to the active tenant', async () => {
      setCurrentTenantSlug('acme')
      mockEdenGet.mockResolvedValueOnce(sampleCollection)
      const { wrapper } = createWrapper()
      const { result } = renderHook(() => useCollection('col-1'), { wrapper })

      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual(sampleCollection)
      expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections/col-1', {
        signal: expect.any(AbortSignal),
        tenantSlug: 'acme',
      })
    })

    it('does not run query when id is empty', () => {
      const { wrapper } = createWrapper()
      const { result } = renderHook(() => useCollection(''), { wrapper })
      expect(result.current.fetchStatus).toBe('idle')
      expect(mockEdenGet).not.toHaveBeenCalled()
    })
  })

  describe('useCollectionByIdentifier', () => {
    it('returns collection directly when fetched by ID successfully', async () => {
      mockEdenGet.mockResolvedValueOnce(sampleCollection)
      const { wrapper } = createWrapper()
      const { result } = renderHook(() => useCollectionByIdentifier('col-1'), { wrapper })

      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual(sampleCollection)
    })

    it('falls back to the shared tenant-pinned list and matches slug if direct lookup fails', async () => {
      setCurrentTenantSlug('acme')
      mockEdenGet
        .mockRejectedValueOnce(new Error('Not found'))
        .mockResolvedValueOnce([sampleCollection])

      const { wrapper, queryClient } = createWrapper()
      const { result } = renderHook(() => useCollectionByIdentifier('articles'), { wrapper })

      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual(sampleCollection)
      expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections/articles', {
        signal: expect.any(AbortSignal),
        tenantSlug: 'acme',
      })
      expect(mockEdenGet).toHaveBeenCalledWith('/admin/collections', {
        signal: expect.any(AbortSignal),
        tenantSlug: 'acme',
      })
      expect(queryClient.getQueryData(collectionsKeys.all('acme'))).toEqual([sampleCollection])
    })

    it('throws if neither direct lookup nor slug match succeeds', async () => {
      mockEdenGet
        .mockRejectedValueOnce(new Error('Direct fail'))
        .mockResolvedValueOnce([sampleCollection])

      const { wrapper } = createWrapper()
      const { result } = renderHook(() => useCollectionByIdentifier('non-existent-slug'), { wrapper })

      await waitFor(() => expect(result.current.isError).toBe(true))
    })
  })

  describe('useCreateCollection', () => {
    it('performs online mutation pinned to the tenant and invalidates only that tenant list', async () => {
      setCurrentTenantSlug('acme')
      mockEdenPostForTenant.mockResolvedValueOnce(sampleCollection)
      const { wrapper, queryClient } = createWrapper()
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

      const { result } = renderHook(() => useCreateCollection(), { wrapper })
      await result.current.mutateAsync({
        name: 'Articles',
        fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
      })

      expect(mockEdenPostForTenant).toHaveBeenCalledWith(
        '/admin/collections',
        expect.objectContaining({ name: 'Articles' }),
        'acme'
      )
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all('acme') })
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: collectionsKeys.all('globex') })
    })
  })

  describe('useUpdateCollection', () => {
    it('performs online mutation and invalidates tenant-scoped collections and detail queries', async () => {
      setCurrentTenantSlug('acme')
      mockEdenPut.mockResolvedValueOnce(sampleCollection)
      const { wrapper, queryClient } = createWrapper()
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

      const { result } = renderHook(() => useUpdateCollection(), { wrapper })
      await result.current.mutateAsync({
        id: 'col-1',
        input: { name: 'Updated Articles' },
      })

      expect(mockEdenPut).toHaveBeenCalledWith('/admin/collections/col-1', { name: 'Updated Articles' }, { tenantSlug: 'acme' })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all('acme') })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.detail('acme', 'col-1') })
    })
  })

  describe('useDeleteCollection', () => {
    it('performs online delete mutation and invalidates tenant-scoped collections list', async () => {
      setCurrentTenantSlug('acme')
      mockEdenDelete.mockResolvedValueOnce(undefined)
      const { wrapper, queryClient } = createWrapper()
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

      const { result } = renderHook(() => useDeleteCollection(), { wrapper })
      await result.current.mutateAsync('col-1')

      expect(mockEdenDelete).toHaveBeenCalledWith('/admin/collections/col-1', { tenantSlug: 'acme' })
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all('acme') })
    })
  })
})
