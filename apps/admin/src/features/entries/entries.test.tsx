import '../../../test-utils/setup'
import { useCollectionByIdentifier } from '@/features/collections/api/collections-api'
import {
  createWrapper,
  mockLayoutChrome,
  mockRouter,
} from '../../../test-utils/component-test-helpers'
import { useEntries } from './api/entries-api'
const { render } = await import('@testing-library/react')
const { cleanup } = await import('@testing-library/react')

let routeSearch: Record<string, unknown> = {}

mockRouter({ tenantSlug: 'tenant-a', collectionId: 'test-collection-id' }, {
  useLocation: () => ({ pathname: '/' }),
  getRouteApi: () => ({
    useSearch: () => routeSearch,
    useNavigate: () => vi.fn(),
  }),
})

vi.mock('@/features/collections/api/collections-api', () => ({
  useCollectionByIdentifier: vi.fn(),
}))

vi.mock('./api/entries-api', () => ({
  useEntries: vi.fn(),
}))

mockLayoutChrome()

vi.mock('./components/entries-delete-dialog', () => ({
  EntriesDeleteDialog: () => <div data-testid='entries-delete-dialog' />,
}))

vi.mock('@/hooks/use-dialog-state', () => ({
  default: () => [null, vi.fn()],
}))

const mockedUseCollectionByIdentifier = useCollectionByIdentifier
const mockedUseEntries = useEntries

async function renderEntries() {
  const { Entries } = await import('./index')
  return render(<Entries />, { wrapper: createWrapper() })
}

describe('Entries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    routeSearch = {}
  })

  afterEach(() => {
    cleanup()
  })

  it('renders loading state', async () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByText('Entries')).toBeInTheDocument()
    expect(view.queryByText(/entries found/i)).toBeNull()
  })

  it('renders entries in a table with one title and an actions menu per entry when data is loaded', async () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
      singleton: false,
      fields: [
        { name: 'title', type: 'text', required: true, localizable: false },
        { name: 'summary', type: 'text', required: false, localizable: false },
      ],
      defaultLocale: 'en',
      supportedLocales: ['en'],
    }
    const mockEntries = {
      data: [
        {
          id: 'e1',
          collectionId: 'test-collection-id',
          slug: 'entry-1',
          status: 'draft',
          version: 3,
          updatedAt: '2026-01-10T09:00:00.000Z',
          createdAt: '2026-01-09T09:00:00.000Z',
          data: { title: 'Entry 1 title', summary: 'Entry 1 summary' },
        },
        {
          id: 'e2',
          collectionId: 'test-collection-id',
          slug: 'entry-2',
          status: 'published',
          version: 4,
          updatedAt: '2026-01-11T09:00:00.000Z',
          createdAt: '2026-01-10T09:00:00.000Z',
          data: { title: 'Entry 2 title', summary: 'Entry 2 summary' },
        },
      ],
      meta: { pagination: { total: 2, page: 1, perPage: 100, hasMore: false } },
    }

    mockedUseCollectionByIdentifier.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: mockEntries,
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByRole('table')).toBeInTheDocument()
    expect(view.getByRole('link', { name: 'Entry 1 title' })).toBeInTheDocument()
    expect(view.getByRole('link', { name: 'Entry 2 title' })).toBeInTheDocument()
    expect(view.queryByText('entry-1')).toBeNull()
    expect(view.queryByText(/version/i)).toBeNull()
    expect(view.getAllByRole('button', { name: /Actions for entry-/i })).toHaveLength(2)
    expect(view.queryByRole('button', { name: /delete/i })).toBeNull()
    expect(view.getByText((text) => text.includes('Blog Posts'))).toBeInTheDocument()
  })

  it('shows create button when collection is loaded', async () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
    }

    mockedUseCollectionByIdentifier.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: {
        data: [{ id: 'e1', collectionId: 'test-collection-id', slug: 'entry-1', status: 'draft' }],
        meta: { pagination: { total: 1, page: 1, perPage: 20, hasMore: false } },
      },
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByText('New entry')).toBeInTheDocument()
  })

  it('displays empty state when no entries', async () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
    }

    mockedUseCollectionByIdentifier.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: { data: [], meta: { pagination: { total: 0, page: 1, perPage: 20, hasMore: false } } },
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByText('No entries found.')).toBeInTheDocument()
  })

  it('displays error state on fetch failure', async () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Network error'),
    } as never)
    mockedUseEntries.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByText('Failed to load data. Please try again.')).toBeInTheDocument()
  })

  it('shows back to collections link', async () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByText('Collections')).toBeInTheDocument()
  })

  it('passes URL search filters and pagination to entries query', async () => {
    routeSearch = { page: 2, pageSize: 20, status: ['published'] }

    mockedUseCollectionByIdentifier.mockReturnValue({
      data: {
        id: 'test-collection-id',
        name: 'Blog Posts',
        slug: 'blog-posts',
        fields: [],
      },
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: { data: [], meta: { pagination: { total: 0, page: 2, perPage: 20, hasMore: false } } },
      isLoading: false,
      error: null,
    } as never)

    await renderEntries()

    expect(mockedUseEntries).toHaveBeenCalledWith({
      collectionId: 'test-collection-id',
      collectionSlug: 'blog-posts',
      enabled: true,
      page: 2,
      perPage: 20,
      status: 'published',
    })
  })

  it('shows quick filters and create shortcut actions', async () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: {
        id: 'test-collection-id',
        name: 'Blog Posts',
        slug: 'blog-posts',
      },
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: {
        data: [{ id: 'e1', collectionId: 'test-collection-id', slug: 'entry-1', status: 'draft' }],
        meta: { pagination: { total: 1, page: 1, perPage: 20, hasMore: false } },
      },
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByRole('button', { name: /status/i })).toBeInTheDocument()
    expect(view.getByRole('link', { name: /^new entry$/i })).toBeInTheDocument()
  })

  it('renders entries even when pagination metadata is missing', async () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: {
        id: 'test-collection-id',
        name: 'Blog Posts',
        slug: 'blog-posts',
      },
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: {
        data: [{ id: 'e1', collectionId: 'test-collection-id', slug: 'entry-1', status: 'draft' }],
      },
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getAllByText('entry-1').length).toBeGreaterThan(0)
  })

  it('does not crash when entries list data is missing', async () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: {
        id: 'test-collection-id',
        name: 'Blog Posts',
        slug: 'blog-posts',
      },
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: {
        meta: { pagination: { total: 0, page: 1, perPage: 20, hasMore: false } },
      },
      isLoading: false,
      error: null,
    } as never)

    const view = await renderEntries()

    expect(view.getByRole('table')).toBeInTheDocument()
  })
})
