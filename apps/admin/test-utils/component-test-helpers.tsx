import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

export function mockLayoutChrome() {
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
}

export function mockRouter(params: Record<string, string>, extra: Record<string, unknown> = {}) {
  vi.mock('@tanstack/react-router', () => {
    return {
      Link: ({ children, ...props }: { children: ReactNode; to: string }) => (
        <a href={props.to}>{children}</a>
      ),
      useParams: vi.fn().mockReturnValue(params),
      useNavigate: vi.fn().mockReturnValue(vi.fn()),
      ...extra,
    }
  })
}

export function mutationStub(overrides: Record<string, unknown> = {}) {
  return { mutateAsync: vi.fn(), isPending: false, ...overrides } as never
}

export function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}
