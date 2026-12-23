import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { render, renderHook, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import {
  createQueryWrapper,
  mockEdenClient,
  mockOfflineSync,
  stubNavigatorOnline,
} from '../../../test-utils/api-test-helpers'

const { edenGet, edenPostForTenant, edenPut, edenDelete } = mockEdenClient()
const { commandQueueAdd } = mockOfflineSync()
vi.mock('@/lib/tenant-storage', () => ({
  ACTIVE_TENANT_STORAGE_KEY: 'edgecms:active-tenant',
  TENANT_SWITCH_EVENT: 'edgecms:tenant-switch',
  getCurrentTenantSlug: () => 'test-tenant',
  setCurrentTenantSlug: vi.fn(),
}))

describe('collections api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubNavigatorOnline(true)
  })

  it('fetches collections with the same route and query key', async () => {
    const { collectionsKeys, useCollections } = await import(
      `./api/collections-api`
    )
    edenGet.mockResolvedValueOnce([{ id: 'c1', name: 'Posts', slug: 'posts' }])
    const { wrapper } = createQueryWrapper()
    const { result } = renderHook(() => useCollections(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual([{ id: 'c1', name: 'Posts', slug: 'posts' }])
    expect(edenGet).toHaveBeenCalledWith('/admin/collections', {
      signal: expect.any(AbortSignal),
      tenantSlug: 'test-tenant',
    })
    expect(collectionsKeys.all('test-tenant')).toEqual(['collections', 'test-tenant'])
    expect(collectionsKeys.detail('test-tenant', 'c1')).toEqual(['collections', 'test-tenant', 'c1'])
  })

  it('keeps the collection empty state action-oriented', async () => {
    const tableSource = readFileSync(new URL('./components/collections-table.tsx', import.meta.url), 'utf8')

    expect(tableSource).toContain('Create a collection')
    expect(tableSource).toContain('modeling content')
  })

  it('renders the collection empty state as a next modeling action', async () => {
    const { CollectionsTable } = await import(`./components/collections-table`)

    const { getByText } = render(<CollectionsTable data={[]} />)

    expect(getByText('No collections yet. Create a collection to start modeling content.')).toBeTruthy()
  })

  it('creates collection and invalidates list query key', async () => {
    const { collectionsKeys, useCreateCollection } = await import(
      `./api/collections-api`
    )
    edenPostForTenant.mockResolvedValueOnce({ id: 'c2', name: 'Products', slug: 'products' })
    const { wrapper, invalidateSpy } = createQueryWrapper()
    const { result } = renderHook(() => useCreateCollection(), { wrapper })

    await result.current.mutateAsync({
      name: 'Products',
      fields: [],
    })

    expect(edenPostForTenant).toHaveBeenCalledWith(
      '/admin/collections',
      {
        name: 'Products',
        fields: [],
      },
      'test-tenant'
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all('test-tenant') })
  })

  it('updates and deletes collection with expected invalidations', async () => {
    const { collectionsKeys, useUpdateCollection, useDeleteCollection } = await import(
      `./api/collections-api`
    )

    edenPut.mockResolvedValueOnce({ id: 'c1', name: 'Posts 2', slug: 'posts' })
    edenDelete.mockResolvedValueOnce(undefined)

    const { wrapper, invalidateSpy } = createQueryWrapper()

    const updateHook = renderHook(() => useUpdateCollection(), { wrapper })
    await updateHook.result.current.mutateAsync({ id: 'c1', input: { name: 'Posts 2' } })
    expect(edenPut).toHaveBeenCalledWith('/admin/collections/c1', { name: 'Posts 2' }, {
      tenantSlug: 'test-tenant',
    })

    const deleteHook = renderHook(() => useDeleteCollection(), { wrapper })
    await deleteHook.result.current.mutateAsync('c1')
    expect(edenDelete).toHaveBeenCalledWith('/admin/collections/c1', {
      tenantSlug: 'test-tenant',
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: collectionsKeys.all('test-tenant') })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: collectionsKeys.detail('test-tenant', 'c1'),
    })
  })

  it('queues create mutation offline for sync replay', async () => {
    const { useCreateCollection } = await import(`./api/collections-api`)
    const { wrapper } = createQueryWrapper()
    const { result } = renderHook(() => useCreateCollection(), { wrapper })

    const restoreOnline = stubNavigatorOnline(false)

    await result.current.mutateAsync({
      name: 'Queued',
      fields: [],
    })

    expect(edenPostForTenant).not.toHaveBeenCalled()
    expect(commandQueueAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: 'httpMutation',
          payload: {
            method: 'POST',
            path: '/admin/collections',
            idempotencyKey: expect.any(String),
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
