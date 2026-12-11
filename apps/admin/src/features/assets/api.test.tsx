import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenGet = vi.fn()
const edenPost = vi.fn()
const edenPostMultipart = vi.fn()
const edenPut = vi.fn()
const edenDelete = vi.fn()
const mockCommandQueueAdd = vi.fn().mockResolvedValue(1)

vi.mock('@/lib/eden-client', () => ({
  edenGet,
  edenPost,
  edenPostMultipart,
  edenPut,
  edenDelete,
}))

vi.mock('@/features/sync/offline-http-queue', () => ({
  canQueueOfflineMutation: () => true,
}))

vi.mock('@/features/sync/local-db', () => ({
  db: {
    commandQueue: {
      add: (...args: unknown[]) => mockCommandQueueAdd(...args),
    },
  },
}))

vi.mock('@/features/sync/sync-store', () => ({
  useSyncStore: {
    getState: () => ({
      refreshCounts: vi.fn().mockResolvedValue(undefined),
    }),
  },
}))

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  return { wrapper, queryClient }
}

describe('assets api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('normalizes search query keys and honors the enabled guard', async () => {
    const { assetsKeys, useSemanticAssetSearch } = await import('./api')
    const { wrapper, queryClient } = createWrapper()

    renderHook(
      () =>
        useSemanticAssetSearch(
          { query: '  hero  ', folder: 'banners', mimeTypePrefix: 'image/' },
          false
        ),
      { wrapper }
    )

    expect(edenPost).not.toHaveBeenCalled()
    expect(
      queryClient.getQueryCache().find({
        queryKey: assetsKeys.search('hero', 'banners', 'image/'),
      })
    ).toBeDefined()

    edenPost.mockResolvedValueOnce([{ id: 'asset-1', filename: 'hero.png', mimeType: 'image/png' }])

    const enabledSearch = renderHook(
      () => useSemanticAssetSearch({ query: '  hero  ', folder: 'banners', mimeTypePrefix: 'image/' }),
      { wrapper }
    )

    await waitFor(() => expect(enabledSearch.result.current.isSuccess).toBe(true))

    // The request body must carry the SAME normalized value the cache key was
    // built from. It used to post the live `input` object (`query: '  hero  '`)
    // while keying the result under the debounced/trimmed `'hero'`, so anything
    // typed inside the 300ms window was cached under a key that does not describe
    // it — and with staleTime 15s the user then read those mismatched results from
    // cache with no network request at all.
    expect(edenPost).toHaveBeenCalledWith('/admin/assets/search', {
      query: 'hero',
      folder: 'banners',
      mimeTypePrefix: 'image/',
    }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(
      queryClient.getQueryData(assetsKeys.search('hero', 'banners', 'image/'))
    ).toEqual([{ id: 'asset-1', filename: 'hero.png', mimeType: 'image/png' }])
  })

  it('never caches a response under a key that describes a different query', async () => {
    const { assetsKeys, useSemanticAssetSearch } = await import('./api')
    const { wrapper, queryClient } = createWrapper()
    // Echo the request back as the payload, so a cache entry can be checked against
    // the query it was actually fetched for instead of against a call index.
    edenPost.mockImplementation(async (_path: string, body: { query: string }) => [
      { id: `hit-for-${body.query}`, filename: `${body.query}.png`, mimeType: 'image/png' },
    ])

    const search = renderHook(
      ({ q }: { q: string }) => useSemanticAssetSearch({ query: q, folder: 'icons' }),
      { wrapper, initialProps: { q: 'logo' } }
    )
    await waitFor(() => expect(edenPost).toHaveBeenCalledTimes(1))
    expect((edenPost.mock.calls[0]![1] as { query: string }).query).toBe('logo')
    await waitFor(() =>
      expect(queryClient.getQueryData(assetsKeys.search('logo', 'icons', ''))).toEqual([
        { id: 'hit-for-logo', filename: 'logo.png', mimeType: 'image/png' },
      ])
    )

    // Keep typing: 'logo' -> 'logos'. The 300ms debounce has not elapsed, so the
    // observer is still keyed under 'logo'. A fetch that starts inside this window
    // (an explicit refetch, a retry, a focus/reconnect refetch) used to post the
    // live value, so the 'logos' payload was written into the 'logo' cache entry —
    // and with staleTime 15_000 the user then read those mismatched results straight
    // from cache with no network request to correct them.
    search.rerender({ q: 'logos' })
    await act(async () => {
      await search.result.current.refetch()
    })

    expect(edenPost).toHaveBeenCalledTimes(2)
    expect((edenPost.mock.calls[1]![1] as { query: string }).query).toBe('logo')
    expect(queryClient.getQueryData(assetsKeys.search('logo', 'icons', ''))).toEqual([
      { id: 'hit-for-logo', filename: 'logo.png', mimeType: 'image/png' },
    ])
  })

  it('invalidates asset list after upload and delete mutations', async () => {
    const { assetsKeys, useDeleteAssets, useUploadAsset } = await import('./api')
    const uploadedAsset = {
      id: 'asset-1',
      filename: 'hero.png',
      mimeType: 'image/png',
      size: 123,
      variants: [],
    }

    edenPost.mockResolvedValueOnce(uploadedAsset).mockResolvedValueOnce({ deletedIds: ['asset-1'] })

    const { wrapper, queryClient } = createWrapper()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

    const upload = renderHook(() => useUploadAsset(), { wrapper })
    await upload.result.current.mutateAsync({
      filename: 'hero.png',
      mimeType: 'image/png',
      contentBase64: 'aGVybw==',
    })

    expect(edenPost).toHaveBeenCalledWith('/admin/assets/upload', {
      filename: 'hero.png',
      mimeType: 'image/png',
      contentBase64: 'aGVybw==',
    })

    const deleteAssets = renderHook(() => useDeleteAssets(), { wrapper })
    await deleteAssets.result.current.mutateAsync(['asset-1'])

    expect(edenPost).toHaveBeenCalledWith('/admin/assets/delete', { ids: ['asset-1'] })
    expect(invalidateSpy).toHaveBeenCalledTimes(2)
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: assetsKeys.all })
  })
})
