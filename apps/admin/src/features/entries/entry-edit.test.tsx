import '../../../test-utils/setup'
import { render } from '@testing-library/react'
import {
  createWrapper,
  mockLayoutChrome,
  mockRouter,
} from '../../../test-utils/component-test-helpers'
import { useCollectionByIdentifier } from '@/features/collections/api/collections-api'
import { useEntryByIdentifier } from './api/entries-api'
import { EntryEdit } from './entry-edit'

mockRouter({
  tenantSlug: 'tenant-a',
  collectionId: 'test-collection-id',
  entryId: 'test-entry-id',
})
mockLayoutChrome()

vi.mock('@/features/collections/api/collections-api', () => ({
  useCollectionByIdentifier: vi.fn(),
}))

vi.mock('./api/entries-api', () => ({
  useEntryByIdentifier: vi.fn(),
}))

const mockedUseCollectionByIdentifier = useCollectionByIdentifier
const mockedUseEntryByIdentifier = useEntryByIdentifier

describe('EntryEdit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('renders loading state', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)
    mockedUseEntryByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<EntryEdit />, { wrapper: createWrapper() })

    expect(view.getByText((text) => text.includes('Edit Entry'))).toBeInTheDocument()
    expect(view.getByText((text) => text.includes('Edit Entry'))).toBeInTheDocument()
  })

  it('renders with existing entry data', () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
      singleton: false,
      fields: [],
      defaultLocale: 'en',
      supportedLocales: ['en'],
    }
    const mockEntry = {
      id: 'test-entry-id',
      collectionId: 'test-collection-id',
      slug: 'test-entry',
      status: 'draft',
      data: { title: 'Test Entry' },
      version: 1,
      createdAt: '2026-01-01',
      updatedAt: '2026-01-10',
    }

    mockedUseCollectionByIdentifier.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntryByIdentifier.mockReturnValue({
      data: mockEntry,
      isLoading: false,
      error: null,
    } as never)

    const view = render(<EntryEdit />, { wrapper: createWrapper() })

    expect(view.getByText((text) => text.includes('Blog Posts'))).toBeInTheDocument()
  })

  it('shows error on fetch failure', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Not found'),
    } as never)
    mockedUseEntryByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    } as never)

    const view = render(<EntryEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Failed to load data. Please try again.')).toBeInTheDocument()
  })

  it('shows error when entry fetch fails', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: { id: 'c1', name: 'Blog Posts' },
      isLoading: false,
      error: null,
    } as never)
    mockedUseEntryByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Entry not found'),
    } as never)

    const view = render(<EntryEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Failed to load data. Please try again.')).toBeInTheDocument()
  })

  it('shows back to entries link', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)
    mockedUseEntryByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<EntryEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Back to Entries')).toBeInTheDocument()
  })
})
