import '../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { useCollection } from '@/features/collections/api/collections-api'
import { FieldRenderer } from './components/field-renderer'
import { EntryCreate } from './entry-create'

vi.mock('@tanstack/react-router', () => {
  return {
    Link: ({ children, ...props }: { children: ReactNode; to: string }) => (
      <a href={props.to}>{children}</a>
    ),
    useParams: vi.fn().mockReturnValue({ collectionId: 'test-collection-id' }),
    useNavigate: vi.fn().mockReturnValue(vi.fn()),
  }
})

vi.mock('@/features/collections/api/collections-api', () => ({
  useCollection: vi.fn(),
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

vi.mock('./components/entry-form', () => ({
  EntryForm: ({ mode, collection }: { mode: string; collection: unknown }) => (
    <div data-testid='entry-form' data-mode={mode}>
      Entry Form ({mode}) - {collection ? 'has collection' : 'no collection'}
    </div>
  ),
}))
vi.mock('@/features/assets/asset-picker', () => ({
  AssetPicker: ({ onChange }: { onChange: (value: unknown) => void }) => (
    <button
      type='button'
      data-testid='open-asset-picker'
      onClick={() => onChange({ assetId: 'asset-1', variant: 'thumb' })}
    >
      Pick Asset
    </button>
  ),
}))

const mockedUseCollection = useCollection

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe('EntryCreate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders heading and description', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    render(<EntryCreate />, { wrapper: createWrapper() })

    expect(screen.getByText((text) => text.includes('Create Entry'))).toBeInTheDocument()
    expect(screen.getByText('Add a new entry to this collection.')).toBeInTheDocument()
  })

  it('shows loading state while collection loads', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    render(<EntryCreate />, { wrapper: createWrapper() })

    expect(screen.queryByTestId('entry-form')).not.toBeInTheDocument()
  })

  it('renders form in create mode when collection is loaded', () => {
    const mockCollection = {
      id: 'test-collection-id',
      name: 'Blog Posts',
      slug: 'blog-posts',
      singleton: false,
      fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
      defaultLocale: 'en',
      supportedLocales: ['en'],
    }

    mockedUseCollection.mockReturnValue({
      data: mockCollection,
      isLoading: false,
      error: null,
    } as never)

    render(<EntryCreate />, { wrapper: createWrapper() })

    const form = screen.getByTestId('entry-form')
    expect(form).toHaveAttribute('data-mode', 'create')
    expect(form).toHaveTextContent('has collection')
  })

  it('shows collection name in heading when loaded', () => {
    mockedUseCollection.mockReturnValue({
      data: { id: 'c1', name: 'Products' },
      isLoading: false,
      error: null,
    } as never)

    render(<EntryCreate />, { wrapper: createWrapper() })

    expect(screen.getByText((text) => text.includes('Products'))).toBeInTheDocument()
  })

  it('shows error on fetch failure', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Not found'),
    } as never)

    render(<EntryCreate />, { wrapper: createWrapper() })

    expect(screen.getByText('Failed to load collection. Please try again.')).toBeInTheDocument()
  })

  it('shows back to entries link', () => {
    mockedUseCollection.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never)

    render(<EntryCreate />, { wrapper: createWrapper() })

    expect(screen.getByText('Back to Entries')).toBeInTheDocument()
  })
})

describe('Media field behavior (create)', () => {
  it('opens asset picker and persists selected asset reference', () => {
    const onChange = vi.fn()
    render(
      <FieldRenderer
        field={{ name: 'heroImage', type: 'media', required: false, localizable: false } as never}
        value={null}
        onChange={onChange}
      />
    )

    fireEvent.click(screen.getByTestId('open-asset-picker'))
    expect(onChange).toHaveBeenCalledWith({ assetId: 'asset-1', variant: 'thumb' })
  })
})
