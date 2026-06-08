import '../../../../test-utils/setup'
import { describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const navigate = vi.fn()
const createMutateAsync = vi.fn()
const updateMutateAsync = vi.fn()
const writeText = vi.fn().mockResolvedValue(undefined)
const toastSuccess = vi.fn()
const toastError = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
}))

vi.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}))

vi.mock('@/features/sync/sync-scheduler', () => ({
  triggerSync: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/features/tenants/api', () => ({
  useCurrentTenantSlug: () => ({ data: 'acme' }),
  useTenant: () => ({ data: { localeCatalog: ['en', 'ms'] } }),
}))

vi.mock('../api/collections-api', () => ({
  useCreateCollection: () => ({ mutateAsync: createMutateAsync }),
  useUpdateCollection: () => ({ mutateAsync: updateMutateAsync }),
}))

vi.mock('./field-editor', () => ({
  FieldEditor: () => <div data-testid='field-editor' />,
}))

const { CollectionForm } = await import(`./collection-form?bypass=${Date.now()}`)

describe('CollectionForm developer export', () => {
  it('copies current form values as TypeScript config', async () => {
    const user = userEvent.setup()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const view = render(
      <CollectionForm
        mode='edit'
        collection={{
          id: 'collection-1',
          name: 'Blog Posts',
          slug: 'blog-posts',
          singleton: false,
          fields: [
            {
              name: 'title',
              type: 'text',
              required: true,
              localizable: true,
              options: { component: 'input' },
            },
          ],
          defaultLocale: 'en',
          supportedLocales: ['en', 'ms'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }}
      />
    )

    const nameInput = view.getByLabelText('Collection Name')
    await user.clear(nameInput)
    await user.type(nameInput, 'News Posts')
    await waitFor(() => expect(view.container.textContent).toContain('"name": "News Posts"'))

    fireEvent.click(view.getByRole('button', { name: /copy config/i }))

    await waitFor(() => expect(writeText).toHaveBeenCalled())
    expect(writeText.mock.calls[0]?.[0]).toContain('"name": "News Posts"')
    expect(writeText.mock.calls[0]?.[0]).toContain('"supportedLocales"')
    expect(toastSuccess).toHaveBeenCalledWith('Collection config copied')
  })
})
