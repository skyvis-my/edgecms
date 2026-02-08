import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { useCollection } from '@/features/collections/api/collections-api'
import { useEntries } from './api/entries-api'

let routeSearch: Record<string, unknown> = {}

vi.mock('@tanstack/react-router', () => {
  const navigateMock = vi.fn()

  return {
    Link: ({ children, ...props }: { children: ReactNode; to: string }) => (
      <a href={props.to}>{children}</a>
    ),
    useParams: vi.fn().mockReturnValue({ collectionId: 'test-collection-id' }),
    useNavigate: vi.fn().mockReturnValue(navigateMock),
    getRouteApi: vi.fn().mockReturnValue({
      useSearch: () => routeSearch,
      useNavigate: () => navigateMock,
    }),
  }
})

vi.mock('@/features/collections/api/collections-api', () => ({
  useCollection: vi.fn(),
}))

vi.mock('./api/entries-api', () => ({
  useEntries: vi.fn(),
}))

vi.mock('@/components/layout/header', () => ({
  Header: ({ children }: { children: ReactNode }) => <header>{children}</header>,
}))

vi.mock('@/components/layout/main', () => ({
  Main: ({ children, ...props }: { children: ReactNode; className?: string }) => (
    <main {...props}>{children}</main>
  ),
}))

vi.mock('@/components/search', () => ({
  Search: () => <div data-testid='search' />,
}))

vi.mock('@/components/theme-switch', () => ({
  ThemeSwitch: () => <div data-testid='theme-switch' />,
}))

vi.mock('@/components/config-drawer', () => ({
  ConfigDrawer: () => <div data-testid='config-drawer' />,
}))

vi.mock('@/components/profile-dropdown', () => ({
  ProfileDropdown: () => <div data-testid='profile-dropdown' />,
}))

vi.mock('./components/entries-delete-dialog', () => ({
  EntriesDeleteDialog: () => <div data-testid='entries-delete-dialog' />,
}))

vi.mock('@/hooks/use-dialog-state', () => ({
  default: () => [null, vi.fn()],
}))

const mockedUseCollection = useCollection
const mockedUseEntries = useEntries

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

async function renderEntries() {
  const { Entries } = await import('./index')
  return render(<Entries />, { wrapper: createWrapper() })
}

describe('Entries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    routeSearch = {}
  })

  it('renders loading state', async () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    await renderEntries()

    expect(screen.getByText('Entries')).toBeInTheDocument()
    expect(
      screen.getByText('Manage entries with quick actions and fast status filtering.')
    ).toBeInTheDocument()
  })

  it('renders entries in a table with inline details and row actions when data is loaded', async () => {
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

    mockedUseCollection.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: mockEntries,
      isLoading: false,
      error: null,
    } as never)

    await renderEntries()

    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByText('entry-1')).toBeInTheDocument()
    expect(screen.getByText('entry-2')).toBeInTheDocument()
    expect(screen.getAllByText(/version/i)).toHaveLength(2)
    expect(screen.getAllByRole('link', { name: /edit/i })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: /delete/i })).toHaveLength(2)
    expect(screen.getByText((text) => text.includes('Blog Posts'))).toBeInTheDocument()
  })

  it('shows create button when collection is loaded', async () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
    }

    mockedUseCollection.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: {
        data: [{ id: 'e1' }],
        meta: { pagination: { total: 1, page: 1, perPage: 20, hasMore: false } },
      },
      isLoading: false,
      error: null,
    } as never)

    await renderEntries()

    expect(screen.getByText('Create Entry')).toBeInTheDocument()
  })

  it('displays empty state when no entries', async () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
    }

    mockedUseCollection.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: { data: [], meta: { pagination: { total: 0, page: 1, perPage: 20, hasMore: false } } },
      isLoading: false,
      error: null,
    } as never)

    await renderEntries()

    expect(
      screen.getByText('No entries yet. Create your first entry to get started.')
    ).toBeInTheDocument()
  })

  it('displays error state on fetch failure', async () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Network error'),
    } as never)
    mockedUseEntries.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    } as never)

    await renderEntries()

    expect(screen.getByText('Failed to load data. Please try again.')).toBeInTheDocument()
  })

  it('shows back to collections link', async () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)
    mockedUseEntries.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    await renderEntries()

    expect(screen.getByText('Back to Collections')).toBeInTheDocument()
  })

  it('passes URL search filters and pagination to entries query', async () => {
    routeSearch = { page: 2, pageSize: 20, status: ['published'] }

    mockedUseCollection.mockReturnValue({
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
      page: 2,
      perPage: 20,
      status: 'published',
    })
  })

  it('shows quick filters and create shortcut actions', async () => {
    mockedUseCollection.mockReturnValue({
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

    await renderEntries()

    expect(screen.getByRole('button', { name: /^all$/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /draft/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /published/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /create entry/i })).toBeInTheDocument()
  })

  it('renders entries even when pagination metadata is missing', async () => {
    mockedUseCollection.mockReturnValue({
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

    await renderEntries()

    expect(screen.getByText('entry-1')).toBeInTheDocument()
  })

  it('does not crash when entries list data is missing', async () => {
    mockedUseCollection.mockReturnValue({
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

    await renderEntries()

    expect(screen.getByRole('button', { name: /^all$/i })).toBeInTheDocument()
  })
})
