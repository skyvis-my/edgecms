import { describe, expect, it, vi } from 'bun:test'
import { render, screen } from '@testing-library/react'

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
  SidebarMenuButton: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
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

vi.mock('./tenant-history', () => ({
  getTenantHistoryStorageKey: () => 'edgecms:tenant-history:acme',
  readTenantHistory: () => [],
  recordTenantHistory: () => [],
}))

const { TenantSwitcher } = await import('./tenant-switcher')

describe('TenantSwitcher copy', () => {
  it('uses workspace wording in the switcher UI', () => {
    render(<TenantSwitcher />)

    expect(screen.getAllByText('Workspace').length).toBeGreaterThan(0)
    expect(screen.getByText('Workspaces')).toBeInTheDocument()
    expect(screen.queryByText('Tenant')).not.toBeInTheDocument()
    expect(screen.queryByText('Tenants')).not.toBeInTheDocument()
  })
})
