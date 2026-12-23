import '../../../../test-utils/setup'
import type { ReactNode } from 'react'
import {
  createWrapper,
  mockRouter,
  mutationStub,
} from '../../../../test-utils/component-test-helpers'
const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')

const mockCreateEntryMutateAsync = vi.fn()
const mockUpdateEntryMutateAsync = vi.fn()

mockRouter({})

vi.mock('@/features/tenants/api', () => ({
  useCurrentTenantSlug: vi.fn().mockReturnValue({ data: 'tenant-a' }),
}))

vi.mock('../api/entries-api', () => ({
  entriesKeys: {
    all: ['entries'] as const,
    lists: () => ['entries', 'list'] as const,
    list: (params?: unknown) => ['entries', 'list', params ?? {}] as const,
    details: () => ['entries', 'detail'] as const,
    detail: (id: string) => ['entries', 'detail', id] as const,
    byIdentifier: (id: string, c?: string) => ['entries', 'detail', id, 'by-identifier', c] as const,
  },
  useCreateEntry: vi.fn().mockReturnValue({ mutateAsync: mockCreateEntryMutateAsync }),
  useUpdateEntry: vi.fn().mockReturnValue({ mutateAsync: mockUpdateEntryMutateAsync }),
  usePublishEntry: vi.fn().mockReturnValue(mutationStub()),
  useUnpublishEntry: vi.fn().mockReturnValue(mutationStub()),
  useSchedulePublish: vi.fn().mockReturnValue(mutationStub()),
  useScheduleUnpublish: vi.fn().mockReturnValue(mutationStub()),
  useCancelSchedule: vi.fn().mockReturnValue(mutationStub()),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useDryRunCommand: vi.fn().mockReturnValue(mutationStub()),
  useExecuteCommand: vi.fn().mockReturnValue(mutationStub()),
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

const { EntryForm } = await import(`./entry-form`)

type Fixture = Record<string, unknown>
type RenderedForm = ReturnType<typeof render>

const TITLE_FIELD = { name: 'title', type: 'text', required: true, localizable: false }
const ARTICLE_FIELDS = [
  TITLE_FIELD,
  { name: 'summary', type: 'text', required: false, localizable: false },
  { name: 'body', type: 'richtext', required: false, localizable: false },
]

const AUTOSAVE_INTERVAL_MS = 30_000
const SERVER_CONFLICT_TITLE = 'Server title v3 from collaborator'

function createCollection(fields = [TITLE_FIELD]): Fixture {
  return {
    id: 'collection-1',
    name: 'Articles',
    slug: 'articles',
    singleton: false,
    defaultLocale: 'en',
    supportedLocales: ['en'],
    fields,
  }
}

function createEntry(overrides: Fixture = {}): Fixture {
  return {
    id: 'entry-1',
    collectionId: 'collection-1',
    slug: 'entry-1',
    status: 'draft',
    version: 2,
    data: { title: 'Sample title' },
    createdAt: '2026-01-10T00:00:00.000Z',
    updatedAt: '2026-01-11T00:00:00.000Z',
    ...overrides,
  }
}

function savedEntryResponse(version: number, title: string): Fixture {
  return { id: 'entry-1', version, slug: 'entry-1', status: 'draft', data: { title } }
}

function renderEntryForm(props: { mode: 'create' | 'edit'; entry?: Fixture; collection: Fixture }) {
  return render(<EntryForm {...props} />, { wrapper: createWrapper() })
}

function fillTitle(view: RenderedForm, value: string) {
  fireEvent.change(view.getByTestId('field-title'), { target: { value } })
}

function titleValue(view: RenderedForm) {
  return (view.getByTestId('field-title') as HTMLInputElement).value
}

function slugValue(view: RenderedForm) {
  return (view.getByLabelText('Slug') as HTMLInputElement).value
}

function clickSave(view: RenderedForm) {
  fireEvent.click(view.getByRole('button', { name: 'Save' }))
}

function tickAutosave() {
  vi.advanceTimersByTime(AUTOSAVE_INTERVAL_MS)
}

async function flushPendingRequests() {
  await Promise.resolve()
  await Promise.resolve()
}

function updateArgs(optimisticVersion: number, extra: Fixture = {}) {
  return expect.objectContaining({ id: 'entry-1', optimisticVersion, ...extra })
}

function expectUpdateSent(optimisticVersion: number, extra?: Fixture) {
  expect(mockUpdateEntryMutateAsync).toHaveBeenCalledWith(updateArgs(optimisticVersion, extra))
}

function expectLastUpdateSent(optimisticVersion: number, extra?: Fixture) {
  expect(mockUpdateEntryMutateAsync).toHaveBeenLastCalledWith(updateArgs(optimisticVersion, extra))
}

function expectSaveDisabled(view: RenderedForm) {
  expect(view.getByRole('button', { name: 'Save' })).toBeDisabled()
}

function expectSaveEnabled(view: RenderedForm) {
  expect(view.getByRole('button', { name: 'Save' })).not.toBeDisabled()
}

/**
 * Renders an entry at version 2, then pushes a server-authored version 3, optionally
 * dirtying the local form first so the collaborator edit surfaces as a conflict.
 */
function renderEntrySyncedToServerVersion3({
  dirtyTitle,
  serverTitle = SERVER_CONFLICT_TITLE,
}: { dirtyTitle?: string; serverTitle?: string } = {}) {
  const entry = createEntry({ data: { title: 'Server title v2' } })
  const collection = createCollection()
  const view = renderEntryForm({ mode: 'edit', entry, collection })

  if (dirtyTitle) {
    fillTitle(view, dirtyTitle)
    expect(view.queryByTestId('version-conflict-banner')).toBeNull()
  }

  view.rerender(
    <EntryForm
      mode='edit'
      entry={{ ...entry, version: 3, data: { title: serverTitle } }}
      collection={collection}
    />
  )

  return view
}

describe('EntryForm layout', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    mockCreateEntryMutateAsync.mockResolvedValue({})
    mockUpdateEntryMutateAsync.mockResolvedValue({})
  })

  it('keeps article fields visible with collapsed metadata', () => {
    const view = renderEntryForm({
      mode: 'edit',
      entry: createEntry({
        data: { title: 'Sample title', summary: 'Sample summary', body: 'Long body' },
      }),
      collection: createCollection(ARTICLE_FIELDS),
    })

    expect(view.getByText('Entry details').closest('details')?.open).toBe(false)
    expect(view.getByTestId('field-body')).toBeInTheDocument()
  })

  it('retains the unsaved title after a failed create', async () => {
    mockCreateEntryMutateAsync.mockRejectedValueOnce(new Error('Invalid entry'))
    const view = renderEntryForm({ mode: 'create', collection: createCollection() })
    fillTitle(view, 'Keep this title')
    clickSave(view)
    await waitFor(() => expect(mockCreateEntryMutateAsync).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(view.getByText('Unsaved')).toBeInTheDocument())
    expect(titleValue(view)).toBe('Keep this title')
  })

  it('stays in the editor when the offline queue returns no saved entry', async () => {
    mockCreateEntryMutateAsync.mockResolvedValueOnce(undefined)
    const onSaved = vi.fn()
    const view = render(
      <EntryForm mode='create' collection={createCollection()} onSaved={onSaved} />,
      { wrapper: createWrapper() }
    )
    fillTitle(view, 'Local draft')
    clickSave(view)
    await waitFor(() => expect(mockCreateEntryMutateAsync).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(view.getByText('Unsaved')).toBeInTheDocument())
    expect(onSaved).not.toHaveBeenCalled()
    expect(titleValue(view)).toBe('Local draft')
  })

  it('keeps manual slug and does not override from title once slug has value', () => {
    const view = renderEntryForm({ mode: 'create', collection: createCollection() })

    fireEvent.change(view.getByLabelText('Slug'), { target: { value: 'My Manual Slug' } })
    expect(slugValue(view)).toBe('My Manual Slug')

    fillTitle(view, 'New Title Here')
    expect(slugValue(view)).toBe('My Manual Slug')
  })

  it('keeps lifecycle status read-only in the content editor', () => {
    const view = renderEntryForm({
      mode: 'edit',
      entry: createEntry({ status: 'published' }),
      collection: createCollection(),
    })

    expect(view.getByTestId('entry-status')).toHaveTextContent('Published')
    expect(view.queryByRole('combobox', { name: 'Status' })).toBeNull()
  })

  it('shows an autosave conflict warning before saving over a newer draft', () => {
    const view = renderEntryForm({
      mode: 'edit',
      entry: createEntry({ serverDraftVersion: 3 }),
      collection: createCollection(),
    })

    expect(view.getByText(/Review the latest version before saving/)).toBeTruthy()
  })

  it('saves content with optimistic version and no lifecycle status', async () => {
    const view = renderEntryForm({
      mode: 'edit',
      entry: createEntry({ status: 'published' }),
      collection: createCollection(),
    })

    fillTitle(view, 'Updated title')
    clickSave(view)

    await waitFor(() => {
      expect(mockUpdateEntryMutateAsync).toHaveBeenCalledWith({
        id: 'entry-1',
        input: expect.not.objectContaining({ status: expect.any(String) }),
        optimisticVersion: 2,
      })
    })
  })

  it('renders schedule button and opens scheduling panel with datetime pickers (C-07)', () => {
    const view = renderEntryForm({
      mode: 'edit',
      entry: createEntry(),
      collection: createCollection(),
    })

    const scheduleBtn = view.getByRole('button', { name: /Schedule/i })
    expect(scheduleBtn).toBeInTheDocument()

    fireEvent.click(scheduleBtn)
    expect(view.getByTestId('scheduling-panel')).toBeInTheDocument()
    expect(view.getByLabelText(/Publish Date & Time/i)).toBeInTheDocument()
  })

  it('triggers periodic draft auto-save when form is dirty (C-06)', async () => {
    vi.useFakeTimers()
    try {
      const view = renderEntryForm({
        mode: 'edit',
        entry: createEntry({ data: { title: 'Initial title' } }),
        collection: createCollection(),
      })

      fillTitle(view, 'Dirty draft')
      tickAutosave()

      expectUpdateSent(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('updates optimistic version after autosave so manual save uses latest version', async () => {
    vi.useFakeTimers()
    try {
      mockUpdateEntryMutateAsync.mockResolvedValueOnce(savedEntryResponse(3, 'Dirty draft'))

      const view = renderEntryForm({
        mode: 'edit',
        entry: createEntry({ data: { title: 'Initial title' } }),
        collection: createCollection(),
      })

      fillTitle(view, 'Dirty draft')
      tickAutosave()
      await flushPendingRequests()

      expectUpdateSent(2)

      fillTitle(view, 'Dirty draft 2')
      clickSave(view)

      await waitFor(() => expectLastUpdateSent(3))
    } finally {
      vi.useRealTimers()
    }
  })

  it('detects version conflict when form is dirty and newer version arrives from server', async () => {
    const view = renderEntrySyncedToServerVersion3({ dirtyTitle: 'Local dirty title' })

    expect(view.getByTestId('version-conflict-banner')).toBeInTheDocument()
    expect(view.getByText(/A newer version of this entry exists on the server/)).toBeInTheDocument()
    expectSaveDisabled(view)
  })

  it('allows discarding local dirty changes to reload remote server version on conflict', async () => {
    const view = renderEntrySyncedToServerVersion3({ dirtyTitle: 'Local dirty edit' })

    expect(view.getByTestId('version-conflict-banner')).toBeInTheDocument()

    fireEvent.click(view.getByTestId('conflict-discard-button'))

    expect(view.queryByTestId('version-conflict-banner')).toBeNull()
    expect(titleValue(view)).toBe(SERVER_CONFLICT_TITLE)
    expectSaveEnabled(view)
  })

  it('allows force overwriting the server version when in conflict state', async () => {
    mockUpdateEntryMutateAsync.mockResolvedValueOnce(
      savedEntryResponse(4, 'Force overwrite title')
    )

    const view = renderEntrySyncedToServerVersion3({ dirtyTitle: 'Force overwrite title' })

    expect(view.getByTestId('version-conflict-banner')).toBeInTheDocument()

    fireEvent.click(view.getByTestId('conflict-overwrite-button'))

    await waitFor(() =>
      expectUpdateSent(3, {
        input: expect.objectContaining({
          data: expect.objectContaining({ title: 'Force overwrite title' }),
        }),
      })
    )

    expect(view.queryByTestId('version-conflict-banner')).toBeNull()
  })

  it('silently accepts newer remote version without conflict when form is clean', async () => {
    const view = renderEntrySyncedToServerVersion3({ serverTitle: 'Server title v3' })

    expect(view.queryByTestId('version-conflict-banner')).toBeNull()

    fillTitle(view, 'New edit after clean sync')
    clickSave(view)

    await waitFor(() => expectUpdateSent(3))
  })
})
