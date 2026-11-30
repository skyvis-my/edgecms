import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { render, screen } from '@testing-library/react'

const mutate = vi.fn()
const usePluginsResult = vi.fn()

vi.mock('./api', () => ({
  usePlugins: () => usePluginsResult(),
  useTogglePlugin: () => ({ mutate, isPending: false }),
}))

const loadedPlugin = {
  name: 'audit-trail',
  enabled: true,
  hooks: ['beforeCommand'],
  aiTools: [],
  routes: ['health'],
  adminRoutes: [],
  publicRoutes: [],
  status: 'loaded' as const,
  sandbox: 'trusted_catalog' as const,
  adminMenu: [],
}

const blockedPlugin = {
  ...loadedPlugin,
  name: 'unknown-plugin',
  status: 'blocked' as const,
  reason: 'Plugin is not in trusted catalog and was not loaded',
}

async function renderPanel(user?: { role?: unknown }) {
  const { PluginsPanel } = await import('./plugins-panel')
  return render(<PluginsPanel user={user} />)
}

describe('PluginsPanel plugin toggle authorization surface', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePluginsResult.mockReturnValue({ data: [loadedPlugin, blockedPlugin], isLoading: false })
  })

  it('renders an actionable toggle for the instance owner', async () => {
    // The API also accepts `super_admin`; hasSuperAdminRole normalizes the separator.
    await renderPanel({ role: 'super_admin' })

    expect(screen.getByRole('switch', { name: 'Toggle audit-trail' })).toBeEnabled()
    // Pre-existing rule: blocked plugins stay non-toggleable even for the owner.
    expect(screen.getByRole('switch', { name: 'Toggle unknown-plugin' })).toBeDisabled()
    expect(screen.queryByText(/Only the instance owner/)).toBeNull()
  })

  it('hides the toggle and explains why for a global admin', async () => {
    await renderPanel({ role: 'admin' })

    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.getByText('Only the instance owner can change plugin state.')).toBeInTheDocument()
    // Read access is unchanged: GET /api/admin/plugins still allows non-owners.
    expect(screen.getAllByText('Loaded')).toHaveLength(1)
    expect(screen.getAllByText('Blocked')).toHaveLength(1)
  })

  it('hides the toggle for editor and viewer roles and when the user is unavailable', async () => {
    for (const role of ['editor', 'viewer']) {
      const { unmount } = await renderPanel({ role })
      expect(screen.queryByRole('switch')).toBeNull()
      expect(
        screen.getByText('Only the instance owner can change plugin state.')
      ).toBeInTheDocument()
      unmount()
    }

    await renderPanel(undefined)
    expect(screen.queryByRole('switch')).toBeNull()
  })
})
