import '../../../test-utils/setup'
import { cleanup, render } from '@testing-library/react'
import {
  createWrapper,
  mockLayoutChrome,
  mockRouter,
} from '../../../test-utils/component-test-helpers'
import { useCollectionByIdentifier } from '@/features/collections/api/collections-api'
import { EntryCreate } from './entry-create'

mockRouter({ tenantSlug: 'tenant-a', collectionId: 'test-collection-id' })
mockLayoutChrome()

vi.mock('@/features/collections/api/collections-api', () => ({
  useCollectionByIdentifier: vi.fn(),
}))

const mockedUseCollectionByIdentifier = useCollectionByIdentifier

describe('EntryCreate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('renders heading and description', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<EntryCreate />, { wrapper: createWrapper() })

    expect(view.getByText((text) => text.includes('Create Entry'))).toBeInTheDocument()
  })

  it('shows loading state while collection loads', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<EntryCreate />, { wrapper: createWrapper() })

    expect(view.getByText((text) => text.includes('Create Entry'))).toBeInTheDocument()
  })

  it('renders loaded collection heading', () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
      singleton: false,
      fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
      defaultLocale: 'en',
      supportedLocales: ['en'],
    }

    mockedUseCollectionByIdentifier.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)

    const view = render(<EntryCreate />, { wrapper: createWrapper() })

    expect(view.getByText((text) => text.includes('Blog Posts'))).toBeInTheDocument()
  })

  it('shows collection name in heading when loaded', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: {
        id: 'c1',
        name: 'Products',
        slug: 'products',
        singleton: false,
        fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
        defaultLocale: 'en',
        supportedLocales: ['en'],
      },
      isLoading: false,
      error: null,
    } as never)

    const view = render(<EntryCreate />, { wrapper: createWrapper() })

    expect(view.getByText((text) => text.includes('Products'))).toBeInTheDocument()
  })

  it('shows error on fetch failure', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Not found'),
    } as never)

    const view = render(<EntryCreate />, { wrapper: createWrapper() })

    expect(view.getByText('Failed to load collection. Please try again.')).toBeInTheDocument()
  })

  it('shows back to entries link', () => {
    mockedUseCollectionByIdentifier.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<EntryCreate />, { wrapper: createWrapper() })

    expect(view.getAllByText('Back to Entries').length).toBeGreaterThan(0)
  })
})
