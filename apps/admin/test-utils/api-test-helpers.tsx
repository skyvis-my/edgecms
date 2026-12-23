import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { vi } from 'bun:test'
import type { ReactNode } from 'react'

export function mockEdenClient() {
  const mocks = {
    edenGet: vi.fn(),
    edenPost: vi.fn(),
    edenPostMultipart: vi.fn(),
    edenPostForTenant: vi.fn(),
    edenPatch: vi.fn(),
    edenPut: vi.fn(),
    edenDelete: vi.fn(),
  }

  vi.mock('@/lib/eden-client', () => mocks)

  return mocks
}

export function mockOfflineSync() {
  const commandQueueAdd = vi.fn().mockResolvedValue(1)

  vi.mock('@/features/sync/offline-http-queue', () => ({
    canQueueOfflineMutation: () => true,
  }))

  vi.mock('@/features/sync/local-db', () => ({
    db: {
      commandQueue: {
        add: (...args: unknown[]) => commandQueueAdd(...args),
        where: vi.fn().mockReturnValue({
          equals: vi.fn().mockReturnValue({
            count: vi.fn().mockResolvedValue(0),
          }),
        }),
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

  return { commandQueueAdd }
}

export function mockCommandSystem() {
  const mutateAsync = vi.fn()

  vi.mock('@/features/commands/use-execute-command', () => ({
    useExecuteCommand: () => ({
      mutateAsync,
    }),
    useDryRunCommand: () => ({
      mutateAsync: vi.fn(),
    }),
  }))

  return { mutateAsync }
}

export function mockTenantStorage() {
  vi.mock('@/lib/tenant-storage', () => ({
    getCurrentTenantSlug: () => 'test-tenant',
    setCurrentTenantSlug: vi.fn(),
  }))
}

export function createQueryWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

  return { wrapper, queryClient, invalidateSpy }
}

export function stubNavigatorOnline(online: boolean) {
  const original = navigator.onLine
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: online })

  return () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: original })
  }
}
