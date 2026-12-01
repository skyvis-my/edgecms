import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'

const resolveTenantSlugFromLocationMock = mock(() => null as string | null)
const recordTenantHistoryMock = mock(
  () => [] as Array<{ path: string; label: string; timestamp: string }>
)
const removeTenantHistoryItemMock = mock(
  () => [] as Array<{ path: string; label: string; timestamp: string }>
)
let mockPathname = '/collections'
let mockHistoryEntries: Array<{ path: string; label: string; timestamp: string }> = []
// Query-state overrides for the list hooks. Defaults preserve the original
// fixed mock shapes exactly; error/pending tests replace them per-case.
let mockTenantsResult: Record<string, unknown> | null = null
let mockWorkspacesResult: Record<string, unknown> | null = null

mock.module('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: mockPathname }),
  useNavigate: () => mock(() => {}),
}))

mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <div onClick={onClick}>{children}</div>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

mock.module('@/components/ui/sidebar', () => ({
  SidebarMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SidebarMenuButton: ({ children }: { children: React.ReactNode }) => (
    <button type='button'>{children}</button>
  ),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  useSidebar: () => ({ isMobile: false }),
}))

mock.module('../api', () => ({
  getCurrentTenantSlug: () => 'acme',
  setCurrentTenantSlug: mock(() => {}),
  useTenants: (enabled: boolean) =>
    mockTenantsResult ?? {
      data: enabled ? [{ id: '1', name: 'acme', slug: 'acme', status: 'active' }] : undefined,
    },
  useTenantWorkspaces: (userId: unknown) =>
    mockWorkspacesResult ?? {
      data: userId === 'editor-1' ? [{ id: '2', name: 'Editorial', slug: 'editorial' }] : undefined,
    },
  // Preserve exports that other test files may need
  tenantsKeys: { all: ['tenants'], detail: (slug: string) => ['tenants', slug], current: ['tenant-current'] },
  TENANT_USER_ROLES: ['owner', 'admin', 'member'],
  useUpdateTenantUserRole: () => ({ mutateAsync: mock(() => {}), isPending: false }),
  useTenant: () => ({ data: null }),
  useCreateTenant: () => ({ mutateAsync: mock(() => {}) }),
  useUpdateTenant: () => ({ mutateAsync: mock(() => {}) }),
  useDeleteTenant: () => ({ mutateAsync: mock(() => {}) }),
  useInviteTenantUser: () => ({ mutateAsync: mock(() => {}) }),
  useRemoveTenantUser: () => ({ mutateAsync: mock(() => {}) }),
}))

mock.module('@/lib/tenant-route', () => ({
  buildTenantAdminUrl: (slug: string) => `/tenants/${slug}/collections`,
  buildTenantRedirectUrl: (path: string, slug: string) => `/tenants/${slug}${path}`,
  isTenantManagementPath: () => false,
  resolveTenantSlugFromLocation: resolveTenantSlugFromLocationMock,
}))

mock.module('./tenant-history', () => ({
  getTenantHistoryStorageKey: () => 'edgecms:tenant-history:acme',
  readTenantHistory: () => mockHistoryEntries,
  recordTenantHistory: (...args: unknown[]) => recordTenantHistoryMock(...args),
  removeTenantHistoryItem: (...args: unknown[]) => removeTenantHistoryItemMock(...args),
  buildHistoryLabel: (path: string) => path,
  resolveHistoryPathForTenant: (path: string, slug: string | null) =>
    slug ? `/tenants/${slug}${path}` : path,
  extractTenantSlugFromHistoryPath: () => null,
}))

const { TenantSwitcher } = await import('./tenant-switcher')
const superAdmin = { role: 'superadmin' }

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe('TenantSwitcher copy', () => {
  beforeEach(() => {
    mockPathname = '/collections'
    mockHistoryEntries = []
    mockTenantsResult = null
    mockWorkspacesResult = null
    recordTenantHistoryMock.mockReset()
    removeTenantHistoryItemMock.mockReset()
    recordTenantHistoryMock.mockImplementation(() => [])
    removeTenantHistoryItemMock.mockImplementation(() => [])
  })

  it('uses global wording when URL has no tenant slug', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)

    render(<TenantSwitcher user={superAdmin} />, { wrapper: createWrapper() })

    expect(screen.getByText('Global')).toBeInTheDocument()
    expect(screen.getByText('Tenants')).toBeInTheDocument()
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText('Workspaces')).not.toBeInTheDocument()
  })

  it('shows an editor only their assigned workspaces', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)

    render(<TenantSwitcher user={{ id: 'editor-1', role: 'editor' }} />, { wrapper: createWrapper() })

    expect(screen.getByText('Editorial')).toBeInTheDocument()
    expect(screen.queryByText('acme')).not.toBeInTheDocument()
    expect(screen.queryByText('Super Admin')).not.toBeInTheDocument()
  })

  it('uses tenant wording when URL includes tenant slug', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')

    render(<TenantSwitcher user={superAdmin} />, { wrapper: createWrapper() })

    expect(screen.getAllByText('Tenant').length).toBeGreaterThan(0)
    expect(screen.getByText('Tenants')).toBeInTheDocument()
  })

  it('does not record current URL on first render, only when navigating away', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')
    const { rerender } = render(<TenantSwitcher user={superAdmin} />, { wrapper: createWrapper() })

    expect(recordTenantHistoryMock).not.toHaveBeenCalled()

    mockPathname = '/entries'
    recordTenantHistoryMock.mockReturnValueOnce(mockHistoryEntries)
    rerender(<TenantSwitcher user={superAdmin} />)

    expect(recordTenantHistoryMock).toHaveBeenCalledTimes(1)
    expect(recordTenantHistoryMock.mock.calls[0]?.[1]).toBe('/collections')
  })

  it('shows a subtle current URL dot indicator without text', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')
    mockHistoryEntries = [
      { path: '/tenants/acme/collections', label: 'Collections', timestamp: 'now' },
    ]
    render(<TenantSwitcher user={superAdmin} />, { wrapper: createWrapper() })

    expect(screen.getByTestId('current-history-dot')).toBeInTheDocument()
    expect(screen.queryByText('Current URL')).not.toBeInTheDocument()
    expect(screen.queryByText('Current')).not.toBeInTheDocument()
  })

  it('shows hover clear control and removes an item when clicked', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')
    mockHistoryEntries = [
      { path: '/tenants/acme/collections', label: 'Collections', timestamp: 'now' },
    ]
    removeTenantHistoryItemMock.mockReturnValueOnce([])

    render(<TenantSwitcher user={superAdmin} />, { wrapper: createWrapper() })
    fireEvent.click(screen.getByRole('button', { name: 'Clear history item Collections' }))

    expect(removeTenantHistoryItemMock).toHaveBeenCalled()
  })

  // Item 2 (lane tau): a failed workspace list (401/5xx/offline) used to render
  // exactly like an account with zero memberships because the component only
  // read `data ?? []`. Error state, empty state and pending state must be
  // distinguishable in the UI.
  it('renders an error affordance when the workspace list fails, not the empty list', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)
    mockWorkspacesResult = {
      data: undefined,
      error: new Error('Request failed with status 403'),
      isPending: false,
    }

    render(<TenantSwitcher user={{ id: 'editor-1', role: 'editor' }} />, {
      wrapper: createWrapper(),
    })

    expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t load tenants/i)
    expect(screen.queryByText('No tenants yet')).not.toBeInTheDocument()
    expect(screen.queryByText('Loading tenants...')).not.toBeInTheDocument()
  })

  it('renders an explicit empty state (without the error affordance) when memberships are empty', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)
    mockWorkspacesResult = { data: [], error: null, isPending: false }

    render(<TenantSwitcher user={{ id: 'editor-1', role: 'editor' }} />, {
      wrapper: createWrapper(),
    })

    expect(screen.getByText('No tenants yet')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Loading tenants...')).not.toBeInTheDocument()
  })

  it('does not flash the empty state while the workspace query is still pending', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)
    mockWorkspacesResult = { data: undefined, error: null, isPending: true }

    render(<TenantSwitcher user={{ id: 'editor-1', role: 'editor' }} />, {
      wrapper: createWrapper(),
    })

    expect(screen.getByText('Loading tenants...')).toBeInTheDocument()
    expect(screen.queryByText('No tenants yet')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('surfaces the error affordance for the super-admin tenant list too', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)
    mockTenantsResult = {
      data: undefined,
      error: new Error('Request failed with status 500'),
      isPending: false,
    }

    render(<TenantSwitcher user={superAdmin} />, { wrapper: createWrapper() })

    expect(screen.getByRole('alert')).toHaveTextContent(/couldn.t load tenants/i)
    expect(screen.queryByText('No tenants yet')).not.toBeInTheDocument()
  })
})
