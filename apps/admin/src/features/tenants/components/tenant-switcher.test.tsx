import { describe, expect, it, vi } from 'bun:test'
import { render, screen } from '@testing-library/react'

const resolveTenantSlugFromLocationMock = vi.fn(() => null)

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
}))

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: '/collections' }),
  useNavigate: () => vi.fn(),
}))

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/components/ui/sidebar', () => ({
  SidebarMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SidebarMenuButton: ({ children }: { children: React.ReactNode }) => (
    <button type='button'>{children}</button>
  ),
  SidebarMenuItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  useSidebar: () => ({ isMobile: false }),
}))

vi.mock('../api', () => ({
  getCurrentTenantSlug: () => 'acme',
  setCurrentTenantSlug: vi.fn(),
  useTenants: () => ({
    data: [{ id: '1', name: 'acme', slug: 'acme', status: 'active' }],
  }),
}))

vi.mock('@/lib/tenant-route', () => ({
  buildTenantAdminUrl: (slug: string) => `/tenants/${slug}/collections`,
  buildTenantRedirectUrl: (path: string, slug: string) => `/tenants/${slug}${path}`,
  isTenantManagementPath: () => false,
  resolveTenantSlugFromLocation: resolveTenantSlugFromLocationMock,
}))

vi.mock('./tenant-history', () => ({
  getTenantHistoryStorageKey: () => 'edgecms:tenant-history:acme',
  readTenantHistory: () => [],
  recordTenantHistory: () => [],
  extractTenantSlugFromHistoryPath: () => null,
}))

const { TenantSwitcher } = await import('./tenant-switcher')

describe('TenantSwitcher copy', () => {
  it('uses global wording when URL has no tenant slug', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue(null)

    render(<TenantSwitcher />)

    expect(screen.getByText('Global')).toBeInTheDocument()
    expect(screen.getByText('Tenants')).toBeInTheDocument()
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText('Workspaces')).not.toBeInTheDocument()
  })

  it('uses tenant wording when URL includes tenant slug', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')

    render(<TenantSwitcher />)

    expect(screen.getAllByText('Tenant').length).toBeGreaterThan(0)
    expect(screen.getByText('Tenants')).toBeInTheDocument()
  })
})
