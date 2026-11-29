import '../../../test-utils/setup'
import { render } from '@testing-library/react'
import {
  createWrapper,
  mockLayoutChrome,
  mockRouter,
} from '../../../test-utils/component-test-helpers'
import { useCollection } from './api/collections-api'
import { CollectionEdit } from './collection-edit'

mockRouter({ collectionId: 'test-collection-id' })
mockLayoutChrome()

vi.mock('./api/collections-api', () => ({
  useCollection: vi.fn(),
}))

vi.mock('./components/collection-form', () => ({
  CollectionForm: ({ mode, collection }: { mode: string; collection?: unknown }) => (
    <div data-testid='collection-form' data-mode={mode}>
      {collection ? 'Editing collection' : 'No collection data'}
    </div>
  ),
}))

const mockedUseCollection = useCollection

describe('CollectionEdit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders loading state while fetching', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<CollectionEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Edit Collection')).toBeInTheDocument()
    expect(view.getByText('Update your collection definition and fields')).toBeInTheDocument()
    expect(view.queryByTestId('collection-form')).not.toBeInTheDocument()
  })

  it('renders form with existing data', () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
      singleton: false,
      fields: [],
      defaultLocale: 'en',
      supportedLocales: ['en'],
      createdAt: '2026-01-01',
      updatedAt: '2026-01-10',
    }

    mockedUseCollection.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)

    const view = render(<CollectionEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Edit Blog Posts')).toBeInTheDocument()
    const form = view.getByTestId('collection-form')
    expect(form).toHaveAttribute('data-mode', 'edit')
    expect(form).toHaveTextContent('Editing collection')
  })

  it('shows error state on fetch failure', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Not found'),
    } as never)

    const view = render(<CollectionEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Failed to load collection. Please try again.')).toBeInTheDocument()
  })

  it('renders back button to collections', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    const view = render(<CollectionEdit />, { wrapper: createWrapper() })

    expect(view.getByText('Back to collections')).toBeInTheDocument()
  })
})
