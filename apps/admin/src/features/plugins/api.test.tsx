import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenGet = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet,
}))

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  }
}

describe('plugins api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fetches configured plugins from admin API', async () => {
    const { usePlugins } = await import(`./api?bypass=${Date.now()}`)
    edenGet.mockResolvedValueOnce([
      {
        name: 'audit-trace',
        enabled: true,
        hooks: ['beforeCommand', 'afterCommand', 'beforeAiCommand'],
        aiTools: ['pluginUpdateEntry'],
        routes: ['health'],
        status: 'loaded',
        sandbox: 'trusted_catalog',
      },
    ])

    const { wrapper } = createWrapper()
    const hook = renderHook(() => usePlugins(), { wrapper })

    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenCalledWith('/admin/plugins')
    expect(hook.result.current.data).toEqual([
      {
        name: 'audit-trace',
        enabled: true,
        hooks: ['beforeCommand', 'afterCommand', 'beforeAiCommand'],
        aiTools: ['pluginUpdateEntry'],
        routes: ['health'],
        status: 'loaded',
        sandbox: 'trusted_catalog',
      },
    ])
  })
})
