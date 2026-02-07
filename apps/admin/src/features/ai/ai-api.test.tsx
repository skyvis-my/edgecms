import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenPost = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet: vi.fn(),
  edenPost,
  edenPut: vi.fn(),
  edenDelete: vi.fn(),
}))

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('ai api hook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('posts prompt and context to ai command endpoint', async () => {
    const { useAiCommand } = await import('./api')
    edenPost.mockResolvedValueOnce({
      commands: [
        {
          type: 'createEntry',
          payload: { collectionId: 'posts', data: { title: 'Draft' } },
        },
      ],
      explanation: 'Created one draft entry',
    })

    const wrapper = createWrapper()
    const hook = renderHook(() => useAiCommand(), { wrapper })

    const response = await hook.result.current.mutateAsync({
      prompt: 'create a draft post',
      context: { collectionSlug: 'posts', entryId: 'entry_1' },
      dryRun: true,
    })

    expect(edenPost).toHaveBeenCalledWith('/admin/ai/command', {
      prompt: 'create a draft post',
      context: { collectionSlug: 'posts', entryId: 'entry_1' },
      dryRun: true,
    })
    expect(response.explanation).toBe('Created one draft entry')
    expect(response.commands).toHaveLength(1)
  })
})
