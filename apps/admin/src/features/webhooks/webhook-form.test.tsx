import '../../../test-utils/setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { cleanup, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

const navigate = vi.fn()
const createMutateAsync = vi.fn()
const updateMutateAsync = vi.fn()
const toastSuccess = vi.fn()
const toastError = vi.fn()
const toastInfo = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
}))

vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    info: (...args: unknown[]) => toastInfo(...args),
  },
}))

vi.mock('@/features/sync/trigger-sync-lazy', () => ({
  triggerSyncLazy: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/features/tenants/api', () => ({
  useCurrentTenantSlug: () => ({ data: 'acme' }),
}))

vi.mock('./api', () => ({
  useCreateWebhook: () => ({ mutateAsync: createMutateAsync, isPending: false }),
  useUpdateWebhook: () => ({ mutateAsync: updateMutateAsync, isPending: false }),
  useTestWebhook: () => ({ mutateAsync: vi.fn(), isPending: false }),
}))

const { WebhookForm } = await import(`./webhook-form?bypass=${Date.now()}`)

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

beforeEach(() => {
  navigate.mockClear()
  createMutateAsync.mockClear()
  updateMutateAsync.mockClear()
  toastSuccess.mockClear()
  toastError.mockClear()
  toastInfo.mockClear()
})

afterEach(() => {
  cleanup()
})

describe('WebhookForm queued-write honesty (L10b-M1)', () => {
  it('does not claim success when the create was only queued (pendingSync result)', async () => {
    const user = userEvent.setup()
    createMutateAsync.mockResolvedValueOnce({
      id: 'offline-webhook-1',
      url: 'https://example.com/hook',
      pendingSync: true,
    })

    const view = render(<WebhookForm mode='create' />, { wrapper: createWrapper() })
    await user.type(view.getByPlaceholderText('https://example.com/webhook'), 'https://example.com/hook')
    await user.click(view.getByText('Entry Created'))
    await user.click(view.getByRole('button', { name: 'Create Webhook' }))

    await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1))
    expect(toastSuccess).not.toHaveBeenCalledWith('Webhook created successfully')
    expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining('queued'))
  })

  it('does not claim success when the update was only queued (pendingSync result)', async () => {
    const user = userEvent.setup()
    updateMutateAsync.mockResolvedValueOnce({
      id: 'webhook-1',
      url: 'https://example.com/hook',
      pendingSync: true,
    })

    const view = render(
      <WebhookForm
        mode='edit'
        webhook={{
          id: 'webhook-1',
          url: 'https://example.com/hook',
          events: ['entry.created'],
          customHeaders: {},
          secret: 's',
          retryConfig: { maxRetries: 3, timeout: 5000 },
          status: 'enabled',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }}
      />,
      { wrapper: createWrapper() }
    )
    await user.click(view.getByRole('button', { name: 'Update Webhook' }))

    await waitFor(() => expect(updateMutateAsync).toHaveBeenCalledTimes(1))
    expect(toastSuccess).not.toHaveBeenCalledWith('Webhook updated successfully')
    expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining('queued'))
  })

  it('still reports success for a confirmed (non-queued) create', async () => {
    const user = userEvent.setup()
    createMutateAsync.mockResolvedValueOnce({ id: 'real-1', url: 'https://example.com/hook' })

    const view = render(<WebhookForm mode='create' />, { wrapper: createWrapper() })
    await user.type(view.getByPlaceholderText('https://example.com/webhook'), 'https://example.com/hook')
    await user.click(view.getByText('Entry Created'))
    await user.click(view.getByRole('button', { name: 'Create Webhook' }))

    await waitFor(() => expect(createMutateAsync).toHaveBeenCalledTimes(1))
    expect(toastSuccess).toHaveBeenCalledWith('Webhook created successfully')
    expect(toastInfo).not.toHaveBeenCalled()
  })
})
