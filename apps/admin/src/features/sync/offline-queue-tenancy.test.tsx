import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'
import { GLOBAL_TENANT_SCOPE, UNASSIGNED_TENANT_SCOPE } from './local-db'

const mockAdd = vi.fn().mockResolvedValue(1)

vi.mock('./local-db', async () => {
  const actual = await import('./local-db?writerReal')
  return {
    ...actual,
    db: {
      commandQueue: {
        add: (...args: unknown[]) => mockAdd(...args),
      },
      syncState: {
        get: vi.fn().mockResolvedValue({ id: 'global', cursor: 0 }),
        put: vi.fn().mockResolvedValue(undefined),
      },
    },
  }
})

vi.mock('./sync-store', async () => {
  const actual = await import('./sync-store?writerReal')
  return {
    ...actual,
    useSyncStore: { getState: () => ({ refreshCounts: vi.fn().mockResolvedValue(undefined) }) },
  }
})

const { useOfflineMutation } = await import(`./use-offline-mutation?tenancy=${Date.now()}`)
const { queueCommand } = await import(`./queue-command?tenancy=${Date.now()}`)

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return wrapper
}

function setOffline(offline: boolean) {
  Object.defineProperty(globalThis.navigator, 'onLine', {
    configurable: true,
    value: !offline,
  })
}

describe('offline queue records the tenant scope it was created under', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockAdd.mockResolvedValue(1)
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    setOffline(true)
  })

  it('stores the active tenant slug on the queued mutation', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    const wrapper = createWrapper()

    const { result } = renderHook(
      () =>
        useOfflineMutation<{ id: string }, { title: string }>({
          descriptor: {
            method: 'POST',
            path: () => '/admin/entries',
            body: (variables) => variables,
          },
          runOnline: async () => ({ id: 'e-1' }),
          buildOfflineResult: () => ({ id: 'offline-1' }),
        }),
      { wrapper }
    )

    result.current.mutate({ title: 'Draft for acme' })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(mockAdd).toHaveBeenCalledTimes(1)
    const record = mockAdd.mock.calls[0][0] as { tenantSlug?: string | null }
    expect(record.tenantSlug).toBe('acme')
  })

  it('records the global scope rather than null when no tenant is selected', async () => {
    const wrapper = createWrapper()

    const { result } = renderHook(
      () =>
        useOfflineMutation<unknown, { title: string }>({
          descriptor: { method: 'POST', path: () => '/admin/entries', body: (v) => v },
          runOnline: async () => ({}),
          buildOfflineResult: () => ({}),
        }),
      { wrapper }
    )

    result.current.mutate({ title: 'Draft with no tenant' })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    const record = mockAdd.mock.calls[0][0] as { tenantSlug?: string | null }
    // A null scope is not indexable in IndexedDB, so the unscoped queue would be
    // invisible to every tenant-scoped read instead of provably unscoped.
    expect(record.tenantSlug).toBe(GLOBAL_TENANT_SCOPE)
  })

  it('keeps the original scope when a queued command is re-queued', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')

    await queueCommand(
      {
        type: 'updateEntry',
        payload: { entryId: 'e-1', data: { title: 'merged' } },
        actor: { userId: 'local', source: 'admin' },
        timestamp: '2026-01-15T10:00:00.000Z',
      } as never,
      UNASSIGNED_TENANT_SCOPE
    )

    const record = mockAdd.mock.calls[0][0] as { tenantSlug?: string }
    expect(record.tenantSlug).toBe(UNASSIGNED_TENANT_SCOPE)
  })

  it('defaults to the active tenant when no scope is passed', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')

    await queueCommand({
      type: 'updateEntry',
      payload: { entryId: 'e-1', data: { title: 'merged' } },
      actor: { userId: 'local', source: 'admin' },
      timestamp: '2026-01-15T10:00:00.000Z',
    } as never)

    const record = mockAdd.mock.calls[0][0] as { tenantSlug?: string }
    expect(record.tenantSlug).toBe('beta')
  })
})
