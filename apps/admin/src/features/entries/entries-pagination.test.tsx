import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenGet = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet,
  edenPost: vi.fn(),
  edenPut: vi.fn(),
  edenDelete: vi.fn(),
  edenPostForTenant: vi.fn(),
  edenPostMultipart: vi.fn(),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useExecuteCommand: () => ({ mutateAsync: vi.fn() }),
  useDryRunCommand: () => ({ mutateAsync: vi.fn() }),
}))

// Query-string suffix keeps this import distinct from files that mock the
// whole entries-api module (Bun mock registry is keyed by specifier).
const importEntriesApi = () => import('./api/entries-api?pagination-test')

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper, queryClient }
}

const pageResponse = (page: number, slug: string) => ({
  data: [
    {
      id: `e${page}`,
      collectionId: 'c1',
      slug,
      status: 'draft',
      data: {},
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  meta: { pagination: { total: 2, page, perPage: 1, hasMore: page < 2 } },
})

describe('useEntries pagination placeholder', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('keeps the previous page visible while the next page loads (no blank-table flash)', async () => {
    const { useEntries } = await importEntriesApi()

    let resolvePage2!: (value: unknown) => void
    const page2Pending = new Promise((resolve) => {
      resolvePage2 = resolve
    })

    edenGet.mockImplementation((path: string) => {
      if (path.includes('page=2')) return page2Pending
      return Promise.resolve(pageResponse(1, 'page-one'))
    })

    const { wrapper } = createWrapper()
    const { result, rerender } = renderHook(({ page }) => useEntries({ page, perPage: 1 }), {
      initialProps: { page: 1 },
      wrapper,
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.data[0]?.slug).toBe('page-one')

    rerender({ page: 2 })

    // While page 2 is in flight, the previous page's data must remain.
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(true))
    expect(result.current.data?.data[0]?.slug).toBe('page-one')
    expect(result.current.isFetching).toBe(true)

    resolvePage2(pageResponse(2, 'page-two'))

    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false))
    expect(result.current.data?.data[0]?.slug).toBe('page-two')
  })
})