/**
 * r-stats / r6 — the unpublish/publish UI must not announce success when the
 * server could not confirm the Durable Object cancel.
 *
 * `schedulerSyncRequired` means "the arm may still be live", and its failure mode
 * is an UNWANTED PUBLISH (apps/api/src/entries/entries.controller.ts:243-244,
 * :279-280 and apps/api/src/commands/handlers/publishing-handlers.ts:94,178 say so
 * in their own comments). Before this test the admin toasted
 * "Entry unpublished (moved to draft)" for that response 100% of the time.
 *
 * The command transport types the handler payload as `data?: unknown`
 * (packages/schemas/src/commands.ts:216 -> Type.Record(String, Unknown)), so the
 * flag is present in the JSON but has no named type: these tests pin that the
 * admin layer reads it back out instead of discarding it.
 */
import '../../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { ReactNode } from 'react'
const { act, cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')

const mockPublishEntryMutateAsync = vi.fn()
const mockUnpublishEntryMutateAsync = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: vi.fn().mockReturnValue(vi.fn()),
}))

vi.mock('@/features/tenants/api', () => ({
  useCurrentTenantSlug: vi.fn().mockReturnValue({ data: 'tenant-a' }),
}))

vi.mock('../api/entries-api', () => ({
  entriesKeys: {
    all: ['entries'],
    lists: () => ['entries', 'list'],
    list: (params?: unknown) => ['entries', 'list', params],
    details: () => ['entries', 'detail'],
    detail: (id: string) => ['entries', 'detail', id],
  },
  useCreateEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn() }),
  useUpdateEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn() }),
  usePublishEntry: vi.fn().mockReturnValue({
    mutateAsync: mockPublishEntryMutateAsync,
    isPending: false,
  }),
  useUnpublishEntry: vi.fn().mockReturnValue({
    mutateAsync: mockUnpublishEntryMutateAsync,
    isPending: false,
  }),
  useSchedulePublish: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useScheduleUnpublish: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useCancelSchedule: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useDryRunCommand: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
}))

vi.mock('@/features/commands/components/diff-preview', () => ({
  DiffPreview: ({ open }: { open: boolean }) => <div data-testid='diff-preview'>{String(open)}</div>,
}))

vi.mock('./field-renderer', () => ({
  FieldRenderer: ({ field }: { field: { name: string } }) => (
    <input data-testid={`field-${field.name}`} readOnly />
  ),
}))

vi.mock('./locale-switcher', () => ({
  LocaleSwitcher: ({ children }: { children?: ReactNode }) => (
    <div data-testid='locale-switcher'>{children}</div>
  ),
}))

vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children, ...props }: { children?: ReactNode }) => (
    <button type='button' {...props}>
      {children}
    </button>
  ),
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
}))

const { EntryForm } = await import(`./entry-form?bypass=${Date.now()}`)

const publishedEntry = {
  id: 'entry-1',
  collectionId: 'collection-1',
  slug: 'entry-1',
  status: 'published' as const,
  version: 2,
  data: { title: 'Live article' },
  createdAt: '2026-01-10T00:00:00.000Z',
  updatedAt: '2026-01-11T00:00:00.000Z',
}

const draftEntry = { ...publishedEntry, status: 'draft' as const }

const collection = {
  id: 'collection-1',
  name: 'Articles',
  slug: 'articles',
  singleton: false,
  defaultLocale: 'en',
  supportedLocales: ['en'],
  fields: [{ name: 'title', type: 'text' as const, required: true, localizable: false }],
}

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe('EntryForm unconfirmed schedule cancellation', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('warns instead of claiming success when unpublish leaves the arm unconfirmed', async () => {
    const showWarning = vi.spyOn(toast, 'warning').mockImplementation(() => 'id')
    const showSuccess = vi.spyOn(toast, 'success')
    mockUnpublishEntryMutateAsync.mockResolvedValueOnce({
      entry: { ...publishedEntry, status: 'draft' },
      schedulerSyncRequired: true,
    })

    const view = render(
      <EntryForm mode='edit' entry={publishedEntry} collection={collection} />,
      { wrapper: createWrapper() }
    )

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'Unpublish', exact: true }))
    })

    await waitFor(() => expect(mockUnpublishEntryMutateAsync).toHaveBeenCalledWith('entry-1'))
    expect(showSuccess).not.toHaveBeenCalledWith('Entry unpublished (moved to draft)')
    expect(showWarning).toHaveBeenCalledTimes(1)
    expect(String(showWarning.mock.calls[0]?.[0])).toMatch(/may still publish/i)
    expect(String(showWarning.mock.calls[0]?.[0])).toMatch(/unconfirmed|not confirmed|could not be confirmed/i)
  })

  it('warns instead of claiming success when publish leaves the arm unconfirmed', async () => {
    const showWarning = vi.spyOn(toast, 'warning').mockImplementation(() => 'id')
    const showSuccess = vi.spyOn(toast, 'success')
    mockPublishEntryMutateAsync.mockResolvedValueOnce({
      entry: { ...draftEntry, status: 'published' },
      schedulerSyncRequired: true,
    })

    const view = render(
      <EntryForm mode='edit' entry={draftEntry} collection={collection} />,
      { wrapper: createWrapper() }
    )

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'Publish', exact: true }))
    })

    await waitFor(() => expect(mockPublishEntryMutateAsync).toHaveBeenCalledWith('entry-1'))
    expect(showSuccess).not.toHaveBeenCalledWith('Entry published successfully')
    expect(showWarning).toHaveBeenCalledTimes(1)
    expect(String(showWarning.mock.calls[0]?.[0])).toMatch(/may still publish/i)
  })

  it('still reports plain success when the cancellation was confirmed', async () => {
    const showWarning = vi.spyOn(toast, 'warning').mockImplementation(() => 'id')
    const showSuccess = vi.spyOn(toast, 'success')
    mockUnpublishEntryMutateAsync.mockResolvedValueOnce({
      entry: { ...publishedEntry, status: 'draft' },
      schedulerSyncRequired: false,
    })

    const view = render(
      <EntryForm mode='edit' entry={publishedEntry} collection={collection} />,
      { wrapper: createWrapper() }
    )

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'Unpublish', exact: true }))
    })

    await waitFor(() =>
      expect(showSuccess).toHaveBeenCalledWith('Entry unpublished (moved to draft)')
    )
    expect(showWarning).not.toHaveBeenCalled()
  })
})
