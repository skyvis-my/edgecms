import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, screen } from '@testing-library/react'

const resolveTenantSlugFromLocationMock = vi.fn(() => null)
const recordTenantHistoryMock = vi.fn(() => [])
const removeTenantHistoryItemMock = vi.fn(() => [])
let mockPathname = '/collections'
let mockHistoryEntries: Array<{ path: string; label: string; timestamp: string }> = []

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
}))

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: mockPathname }),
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
  readTenantHistory: () => mockHistoryEntries,
  recordTenantHistory: (...args: unknown[]) => recordTenantHistoryMock(...args),
  removeTenantHistoryItem: (...args: unknown[]) => removeTenantHistoryItemMock(...args),
  buildHistoryLabel: (path: string) => path,
  resolveHistoryPathForTenant: (path: string, slug: string | null) =>
    slug ? `/tenants/${slug}${path}` : path,
  extractTenantSlugFromHistoryPath: () => null,
}))

const { TenantSwitcher } = await import('./tenant-switcher')

describe('TenantSwitcher copy', () => {
  beforeEach(() => {
    mockPathname = '/collections'
    mockHistoryEntries = []
    recordTenantHistoryMock.mockReset()
    removeTenantHistoryItemMock.mockReset()
    recordTenantHistoryMock.mockImplementation(() => [])
    removeTenantHistoryItemMock.mockImplementation(() => [])
  })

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

  it('does not record current URL on first render, only when navigating away', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')
    const { rerender } = render(<TenantSwitcher />)

    expect(recordTenantHistoryMock).not.toHaveBeenCalled()

    mockPathname = '/entries'
    recordTenantHistoryMock.mockReturnValueOnce(mockHistoryEntries)
    rerender(<TenantSwitcher />)

    expect(recordTenantHistoryMock).toHaveBeenCalledTimes(1)
    expect(recordTenantHistoryMock.mock.calls[0]?.[1]).toBe('/collections')
  })

  it('shows a subtle current URL dot indicator without text', () => {
    resolveTenantSlugFromLocationMock.mockReturnValue('acme')
    mockHistoryEntries = [
      { path: '/tenants/acme/collections', label: 'Collections', timestamp: 'now' },
    ]
    render(<TenantSwitcher />)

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

    render(<TenantSwitcher />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear history item Collections' }))

    expect(removeTenantHistoryItemMock).toHaveBeenCalled()
  })
})
