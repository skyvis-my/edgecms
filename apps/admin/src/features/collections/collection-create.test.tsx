import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { CollectionCreate } from './collection-create'

vi.mock('@tanstack/react-router', () => {
  return {
    Link: ({ children, ...props }: { children: ReactNode; to: string }) => (
      <a href={props.to}>{children}</a>
    ),
    useNavigate: vi.fn().mockReturnValue(vi.fn()),
  }
})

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

vi.mock('./components/collection-form', () => ({
  CollectionForm: ({ mode, createSingleton }: { mode: string; createSingleton?: boolean }) => (
    <div
      data-testid='collection-form'
      data-mode={mode}
      data-create-singleton={createSingleton ? 'true' : 'false'}
    >
      Collection Form ({mode})
    </div>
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

describe('CollectionCreate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders heading and description', () => {
    render(<CollectionCreate kind='collection' />, { wrapper: createWrapper() })

    expect(screen.getByText('Create Collection')).toBeInTheDocument()
    expect(screen.getByText('Define a new content type for your CMS')).toBeInTheDocument()
  })

  it('renders CollectionForm in create mode', () => {
    render(<CollectionCreate kind='collection' />, { wrapper: createWrapper() })

    const form = screen.getByTestId('collection-form')
    expect(form).toBeInTheDocument()
    expect(form).toHaveAttribute('data-mode', 'create')
    expect(form).toHaveAttribute('data-create-singleton', 'false')
  })

  it('renders back button to collections', () => {
    render(<CollectionCreate kind='collection' />, { wrapper: createWrapper() })

    expect(screen.getByText('Back to collections')).toBeInTheDocument()
  })

  it('renders singleton create page content', () => {
    render(<CollectionCreate kind='singleton' />, { wrapper: createWrapper() })

    expect(screen.getByText('Create Singleton')).toBeInTheDocument()
    expect(screen.getByText('Define a single-entry content type for your CMS')).toBeInTheDocument()
    expect(screen.getByTestId('collection-form')).toHaveAttribute('data-create-singleton', 'true')
  })
})
