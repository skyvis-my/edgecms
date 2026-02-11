import '../../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { EntryForm } from './entry-form'
const { cleanup, fireEvent, render } = await import('@testing-library/react')

vi.mock('@tanstack/react-router', () => ({
  useNavigate: vi.fn().mockReturnValue(vi.fn()),
}))

vi.mock('@/features/tenants/api', () => ({
  useCurrentTenantSlug: vi.fn().mockReturnValue({ data: 'tenant-a' }),
}))

vi.mock('../api/entries-api', () => ({
  useCreateEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn() }),
  useUpdateEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn() }),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useDryRunCommand: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
}))

vi.mock('@/features/commands/components/diff-preview', () => ({
  DiffPreview: ({ open }: { open: boolean }) => (
    <div data-testid='diff-preview'>{String(open)}</div>
  ),
}))

vi.mock('./field-renderer', () => ({
  FieldRenderer: ({
    field,
    value,
    onChange,
  }: {
    field: { name: string }
    value: unknown
    onChange: (value: unknown) => void
  }) => (
    <input
      data-testid={`field-${field.name}`}
      value={typeof value === 'string' ? value : ''}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

vi.mock('./locale-switcher', () => ({
  LocaleSwitcher: ({ children }: { children?: ReactNode }) => (
    <div data-testid='locale-switcher'>{children}</div>
  ),
}))

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })

  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe('EntryForm layout', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('renders a dedicated two-column content editor layout', () => {
    const view = render(
      <EntryForm
        mode='edit'
        entry={{
          id: 'entry-1',
          collectionId: 'collection-1',
          slug: 'entry-1',
          status: 'draft',
          version: 2,
          data: {
            title: 'Sample title',
            summary: 'Sample summary',
            body: 'Long body',
          },
          createdAt: '2026-01-10T00:00:00.000Z',
          updatedAt: '2026-01-11T00:00:00.000Z',
        }}
        collection={{
          id: 'collection-1',
          name: 'Articles',
          slug: 'articles',
          singleton: false,
          defaultLocale: 'en',
          supportedLocales: ['en'],
          fields: [
            { name: 'title', type: 'text', required: true, localizable: false },
            { name: 'summary', type: 'text', required: false, localizable: false },
            { name: 'body', type: 'richtext', required: false, localizable: false },
          ],
        }}
      />,
      { wrapper: createWrapper() }
    )

    const layout = view.getByTestId('entry-content-layout')
    expect(layout.className).toContain('lg:grid-cols-2')
  })

  it('keeps manual slug and does not override from title once slug has value', () => {
    const view = render(
      <EntryForm
        mode='create'
        collection={{
          id: 'collection-1',
          name: 'Articles',
          slug: 'articles',
          singleton: false,
          defaultLocale: 'en',
          supportedLocales: ['en'],
          fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
        }}
      />,
      { wrapper: createWrapper() }
    )

    fireEvent.change(view.getByLabelText('Slug'), { target: { value: 'My Manual Slug' } })
    expect((view.getByLabelText('Slug') as HTMLInputElement).value).toBe('My Manual Slug')

    fireEvent.change(view.getByTestId('field-title'), { target: { value: 'New Title Here' } })
    expect((view.getByLabelText('Slug') as HTMLInputElement).value).toBe('My Manual Slug')
  })
})
