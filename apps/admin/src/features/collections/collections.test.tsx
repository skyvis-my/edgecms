import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { render, renderHook, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import {
  createQueryWrapper,
  mockEdenClient,
  mockOfflineSync,
  mockTenantStorage,
  stubNavigatorOnline,
} from '../../../test-utils/api-test-helpers'

const { edenGet, edenPost, edenPut, edenDelete } = mockEdenClient()
const { commandQueueAdd } = mockOfflineSync()
mockTenantStorage()

describe('collections api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubNavigatorOnline(true)
  })

  it('fetches collections with the same route and query key', async () => {
    const { collectionsKeys, useCollections } = await import(
      `./api/collections-api?bypass=${Date.now()}`
    )
    edenGet.mockResolvedValueOnce([{ id: 'c1', name: 'Posts', slug: 'posts' }])
    const { wrapper } = createQueryWrapper()
    const { result } = renderHook(() => useCollections(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual([{ id: 'c1', name: 'Posts', slug: 'posts' }])
    expect(edenGet).toHaveBeenCalledWith('/admin/collections', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(collectionsKeys.all).toEqual(['collections'])
  })

  it('keeps the collection empty state action-oriented', async () => {
    const tableSource = readFileSync(new URL('./components/collections-table.tsx', import.meta.url), 'utf8')

    expect(tableSource).toContain('Create a collection')
    expect(tableSource).toContain('modeling content')
  })

  it('renders the collection empty state as a next modeling action', async () => {
    const { CollectionsTable } = await import(`./components/collections-table?bypass=${Date.now()}`)

    const { getByText } = render(<CollectionsTable data={[]} />)

    expect(getByText('No collections yet. Create a collection to start modeling content.')).toBeTruthy()
  })

  it('creates collection and invalidates list query key', async () => {
    const { collectionsKeys, useCreateCollection } = await import(
      `./api/collections-api?bypass=${Date.now()}`
    )
    edenPost.mockResolvedValueOnce({ id: 'c2', name: 'Products', slug: 'products' })
    const { wrapper, invalidateSpy } = createQueryWrapper()
    const { result } = renderHook(() => useCreateCollection(), { wrapper })

    await result.current.mutateAsync({
      name: 'Products',
      fields: [],
    })

    expect(edenPost).toHaveBeenCalledWith('/admin/collections', {
      name: 'Products',
      fields: [],
    })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all })
  })

  it('updates and deletes collection with expected invalidations', async () => {
    const { collectionsKeys, useUpdateCollection, useDeleteCollection } = await import(
      `./api/collections-api?bypass=${Date.now()}`
    )

    edenPut.mockResolvedValueOnce({ id: 'c1', name: 'Posts 2', slug: 'posts' })
    edenDelete.mockResolvedValueOnce(undefined)

    const { wrapper, invalidateSpy } = createQueryWrapper()

    const updateHook = renderHook(() => useUpdateCollection(), { wrapper })
    await updateHook.result.current.mutateAsync({ id: 'c1', input: { name: 'Posts 2' } })
    expect(edenPut).toHaveBeenCalledWith('/admin/collections/c1', { name: 'Posts 2' })

    const deleteHook = renderHook(() => useDeleteCollection(), { wrapper })
    await deleteHook.result.current.mutateAsync('c1')
    expect(edenDelete).toHaveBeenCalledWith('/admin/collections/c1')

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.detail('c1') })
  })

  it('queues create mutation offline for sync replay', async () => {
    const { useCreateCollection } = await import(`./api/collections-api?bypass=${Date.now()}`)
    const { wrapper } = createQueryWrapper()
    const { result } = renderHook(() => useCreateCollection(), { wrapper })

    const restoreOnline = stubNavigatorOnline(false)

    await result.current.mutateAsync({
      name: 'Queued',
      fields: [],
    })

    expect(edenPost).not.toHaveBeenCalled()
    expect(commandQueueAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: 'httpMutation',
          payload: {
            method: 'POST',
            path: '/admin/collections',
            body: {
              name: 'Queued',
              fields: [],
            },
          },
        }),
        status: 'pending',
      })
    )

    restoreOnline()
  })
})
