import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenGet = vi.fn()
const useTenants = vi.fn()
const tenantsRefetch = vi.fn()
const fetchHealth = vi.fn()
const useSessionRole = vi.fn(() => 'superadmin')

vi.mock('@/components/layout/auth-page-header', () => ({
  AuthPageHeader: () => <div data-testid='auth-header' />,
}))

vi.mock('@/lib/eden-client', () => ({
  edenGet: (path: string) => (globalThis as { __edenGet: typeof edenGet }).__edenGet(path),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: (globalThis as { __useSessionRole: typeof useSessionRole }).__useSessionRole()
      ? { user: { role: (globalThis as { __useSessionRole: typeof useSessionRole }).__useSessionRole() } }
      : null,
  }),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    preload: _preload,
    children,
    ...props
  }: {
    to: string
    params?: { tenantSlug: string }
    children: ReactNode
    [key: string]: unknown
  }) => (
    <a href={to.replace('$tenantSlug', params?.tenantSlug ?? '')} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@/features/tenants/api', () => ({
  useTenants: (enabled?: boolean, options?: unknown) =>
    (globalThis as { __useTenants: typeof useTenants }).__useTenants(enabled, options),
}))

Object.assign(globalThis, {
  __edenGet: edenGet,
  __useTenants: useTenants,
  __useSessionRole: useSessionRole,
})

import { DashboardPage } from './dashboard-page'

function makeTenant(overrides: Record<string, unknown> = {}) {
  return {
    id: 't1',
    name: 'Acme',
    slug: 'acme',
    status: 'active',
    localeCatalog: ['en-MY'],
    mediaUploadMaxBytes: 1048576,
    mediaUploadMaxDimension: 1920,
    mediaAllowedMimeTypes: ['image/png'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    userCount: 3,
    ...overrides,
  }
}

const HEALTHY = {
  status: 'ok',
  timestamp: new Date().toISOString(),
  version: '0.2.0',
  subsystems: {
    database: { status: 'ok', latencyMs: 12 },
    cache: { status: 'ok', latencyMs: 3 },
    media: 'ok',
    assets: 'ok',
    scheduler: 'ok',
    webhooks: 'ok',
  },
}

const SUMMARY = {
  stats: { collections: 4, entries: 20, publishedEntries: 15 },
  webhooks: { total: 5, enabled: 4, failed: 0, pending: 0, delivered: 4 },
  assets: { tenantId: 't1', assetCount: 7, totalBytes: 2048 },
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return render(<DashboardPage />, { wrapper })
}

async function waitForHealthy() {
  await waitFor(() => {
    expect(screen.getByText('4 collections, 75% published')).toBeInTheDocument()
  })
}

describe('DashboardPage readiness honesty', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionRole.mockReturnValue('superadmin')
    globalThis.fetch = fetchHealth as unknown as typeof fetch
    fetchHealth.mockResolvedValue({ ok: true, json: async () => HEALTHY })
    edenGet.mockResolvedValue(SUMMARY)
    tenantsRefetch.mockResolvedValue(undefined)
    useTenants.mockReturnValue({
      data: [makeTenant(), makeTenant({ id: 't2', name: 'Beta', slug: 'beta', userCount: 9 })],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: tenantsRefetch,
    })
  })

  it('withdraws a healthy sample after a failed probe refresh', async () => {
    renderPage()
    await screen.findByText('All clear')
    fetchHealth.mockResolvedValueOnce({ ok: false })
    fireEvent.click(screen.getByRole('button', { name: /refresh dashboard/i }))
    await screen.findByText(/Failed to fetch system health/)
    expect(screen.queryByText('All clear')).toBeNull()
    expect(screen.queryByText('6/6')).toBeNull()
    expect(screen.queryByText('D1 database 12ms')).toBeNull()
  })

  it('links directly to collections without reloading the app', async () => {
    renderPage()
    expect(await screen.findByRole('link', { name: 'Open Beta' })).toHaveAttribute(
      'href', '/tenants/beta/collections'
    )
  })

  it('does not report cached tenants as active after access fails', async () => {
    useTenants.mockReturnValue({
      data: [makeTenant()],
      isLoading: false,
      error: new Error('Access denied'),
    })
    renderPage()
    await screen.findByText(/Failed to load tenants/)
    expect(screen.queryByText('None')).toBeNull()
    expect(screen.queryByRole('link', { name: /Open Acme/ })).toBeNull()
  })

  it('withdraws cached counts after a failed refresh and restores them on retry', async () => {
    renderPage()
    await screen.findByText('4 collections, 75% published')
    edenGet.mockRejectedValueOnce(new Error('summary unavailable'))
    fireEvent.click(screen.getByRole('button', { name: /refresh dashboard/i }))
    await screen.findByText(/Could not refresh content/)
    expect(screen.queryByText('4 collections, 75% published')).toBeNull()
    expect(screen.queryByText('No current errors')).toBeNull()
    const retry = screen.getAllByRole('button', { name: 'Retry checks' })[0]
    retry.focus()
    fireEvent.click(retry)
    await screen.findByText('4 collections, 75% published')
    expect(screen.queryByText(/Could not refresh content/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Refresh dashboard' })).toHaveFocus()
  })

  for (const [field, value] of [
    ['stats', undefined],
    ['webhooks', { ...SUMMARY.webhooks, failed: undefined }],
    ['assets', undefined],
    ['stats', { ...SUMMARY.stats, entries: -1 }],
  ] as const) {
    it(`does not give an all-clear for malformed ${field} (${JSON.stringify(value)})`, async () => {
      edenGet.mockResolvedValue({ ...SUMMARY, [field]: value })
      renderPage()
      await waitFor(() => expect(edenGet).toHaveBeenCalled())
      await waitFor(() => expect(screen.getByRole('button', { name: /refresh dashboard/i })).toBeEnabled())
      expect(screen.queryByText('No current errors')).toBeNull()
      expect(screen.queryByText('Clear')).toBeNull()
      expect(screen.getByText(/Could not refresh content/)).toBeInTheDocument()
    })
  }

  it('renders the healthy command center when every source is present and ok', async () => {
    renderPage()
    await waitForHealthy()

    expect(screen.getByText('Production ready based on 6 edge bindings')).toBeInTheDocument()
    expect(screen.getByText('All clear')).toBeInTheDocument()
    expect(screen.getByText('No infra action required')).toBeInTheDocument()
    expect(screen.getByRole('meter', { name: 'Readiness score' })).toHaveAttribute('aria-valuenow', '100')
    expect(screen.queryByText('Next action')).toBeNull()
    expect(screen.getByRole('button', { name: /refresh dashboard/i })).toBeInTheDocument()
  })

  it('does not claim production-ready when one binding is missing', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        subsystems: { ...HEALTHY.subsystems, cache: { status: 'missing' } },
      }),
    })

    renderPage()
    await waitForHealthy()

    expect(screen.queryByText('Production ready based on 6 edge bindings')).toBeNull()
    expect(screen.queryByText('All clear')).toBeNull()
    expect(screen.getByText('Degraded')).toBeInTheDocument()
    expect(screen.getByText(/Next action/)).toBeInTheDocument()
    const target = screen.getAllByRole('link', { name: 'Review service checks' })[0]
    expect(target).toHaveAttribute('href', '#dashboard-services')
    expect(document.querySelector('#dashboard-services')).toHaveTextContent('Service Matrix')
  })

  it('does not claim production-ready from a stale health sample', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      }),
    })

    renderPage()
    await waitForHealthy()

    expect(screen.queryByText('Production ready based on 6 edge bindings')).toBeNull()
    expect(screen.queryByText('Stable')).toBeNull()
    expect(screen.queryByText('All clear')).toBeNull()
    expect(screen.queryByText('Clear')).toBeNull()
    expect(screen.getByText(/Health 1h ago/)).toBeInTheDocument()
  })

  it('shows unavailable instead of zero when health fails', async () => {
    fetchHealth.mockResolvedValue({ ok: false })

    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Failed to fetch system health. The API may be unavailable.')
      ).toBeInTheDocument()
    )

    expect(screen.getAllByText('Health unavailable').length).toBeGreaterThan(0)
    expect(screen.queryByText('All clear')).toBeNull()
    expect(screen.queryByText('Production ready based on 6 edge bindings')).toBeNull()
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0)
    expect(screen.queryByText('No infra action required')).toBeNull()
    expect(screen.queryByText('No current errors')).toBeNull()
  })

  it('shows unavailable instead of zero when the summary fails', async () => {
    edenGet.mockRejectedValue(new Error('summary down'))

    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText(
          'Could not refresh content, webhook and media totals.'
        )
      ).toBeInTheDocument()
    )

    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
    expect(screen.queryByText('0 entries')).toBeNull()
    expect(screen.queryByText('Clear')).toBeNull()
    expect(screen.getAllByText(/Reconnect dashboard data/).length).toBeGreaterThan(0)
  })

  it('shows unknown tenant risk instead of None when tenants fail', async () => {
    useTenants.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('tenants down'),
      refetch: tenantsRefetch,
    })

    renderPage()
    await waitForHealthy()

    expect(screen.getByText('Failed to load tenants. Please try again.')).toBeInTheDocument()
    expect(screen.queryByText('None')).toBeNull()
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
  })

  it('does not invent zero media usage for tenants without usage data', async () => {
    renderPage()
    await waitForHealthy()

    // Summary loaded: scoped tenant (t1/Acme) shows its media; Beta is out of
    // scope and must not repeat "unavailable" — header names the scope once.
    expect(screen.queryByText('Media usage unavailable')).toBeNull()
    expect(screen.queryByText('0 B / 0 assets')).toBeNull()
    expect(
      screen.getByText(/Media totals cover only Acme \(acme\)/)
    ).toBeInTheDocument()
    expect(screen.getAllByText('2.0 KB / 7 assets').length).toBe(2)
  })

  it('names the global partition when the summary scope is not a fleet tenant', async () => {
    edenGet.mockResolvedValue({ ...SUMMARY, assets: { tenantId: 'global', assetCount: 7, totalBytes: 2048 } })

    renderPage()
    await waitForHealthy()

    expect(screen.getByText(/Media totals cover only global storage/)).toBeInTheDocument()
    // Header badge is the only numeric media total; no tenant card claims it.
    expect(screen.getAllByText('2.0 KB / 7 assets')).toHaveLength(1)
  })

  it('offers tenant creation on an empty fleet only to global admins', async () => {
    useTenants.mockReturnValue({
      data: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: tenantsRefetch,
    })

    renderPage()
    await waitForHealthy()

    const link = screen.getByRole('link', { name: /create tenant/i })
    expect(link).toHaveAttribute('href', '/admin/tenants/new')
  })

  it('hides tenant creation on an empty fleet from non-admin users', async () => {
    useSessionRole.mockReturnValue('editor')
    useTenants.mockReturnValue({
      data: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: tenantsRefetch,
    })

    renderPage()
    await waitForHealthy()

    expect(screen.getByText(/No tenants found/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /create tenant/i })).toBeNull()
  })

  it('hides tenant creation and the session-pending state fails closed', async () => {
    useSessionRole.mockReturnValue(undefined)
    useTenants.mockReturnValue({
      data: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: tenantsRefetch,
    })

    renderPage()
    await waitForHealthy()

    expect(screen.queryByRole('link', { name: /create tenant/i })).toBeNull()
  })

  it('does not offer tenant creation when the fleet is not empty', async () => {
    renderPage()
    await waitForHealthy()

    expect(screen.queryByRole('link', { name: /create tenant/i })).toBeNull()
  })

  it('prioritizes the next action: data, errors, webhooks, missing, without flagging suspended tenants', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        status: 'degraded',
        timestamp: new Date().toISOString(),
        subsystems: {
          database: { status: 'ok', latencyMs: 20 },
          cache: { status: 'missing' },
          media: { status: 'error', latencyMs: 900 },
          assets: 'ok',
          scheduler: 'ok',
          webhooks: 'ok',
        },
      }),
    })
    edenGet.mockResolvedValue({
      stats: { collections: 2, entries: 10, publishedEntries: 4 },
      webhooks: { total: 6, enabled: 5, failed: 2, pending: 3, delivered: 1 },
      assets: { tenantId: 't1', assetCount: 7, totalBytes: 2048 },
    })
    useTenants.mockReturnValue({
      data: [
        makeTenant(),
        makeTenant({ id: 't2', name: 'Beta', slug: 'beta', status: 'suspended', userCount: 9 }),
      ],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: tenantsRefetch,
    })

    const { container } = renderPage()
    await waitFor(() =>
      expect(screen.getAllByText('Media bucket: Inspect worker logs').length).toBeGreaterThan(0)
    )

    const text = container.textContent ?? ''
    const bannerIndex = text.indexOf('Next action')
    const mediaIndex = text.indexOf('Media bucket: Inspect worker logs')
    const webhookIndex = text.indexOf('Webhook delivery failures')
    const cacheIndex = text.indexOf('KV cache: Bind resource')
    expect(text).not.toContain('Tenant access review')

    expect(bannerIndex).toBeGreaterThanOrEqual(0)
    expect(bannerIndex).toBeLessThan(mediaIndex)
    expect(mediaIndex).toBeLessThan(webhookIndex)
    expect(webhookIndex).toBeLessThan(cacheIndex)
    expect(cacheIndex).toBeGreaterThan(0)
    expect(screen.getByText('Do first')).toBeInTheDocument()
  })

  it('does not report unknown bindings or a clean bill of health while loading', () => {
    fetchHealth.mockReturnValue(new Promise(() => {}))
    renderPage()
    expect(screen.queryByText('DB reports unknown')).toBeNull()
    expect(screen.queryByText('No current errors')).toBeNull()
  })

  it('polls the tenant list every 60s from the dashboard observer', async () => {
    renderPage()
    await waitForHealthy()

    expect(useTenants).toHaveBeenCalledWith(true, { refetchInterval: 60_000 })
  })

  it('does not claim no tenant activity when the tenant list failed to load', async () => {
    useTenants.mockReturnValue({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('tenants down'),
      refetch: tenantsRefetch,
    })

    renderPage()
    await waitForHealthy()

    expect(
      screen.getByText(/Tenant data unavailable — largest workspaces cannot be shown/)
    ).toBeInTheDocument()
    expect(screen.queryByText('No tenant activity yet.')).toBeNull()
  })

  it('keeps the no-activity empty text when the fleet is genuinely empty', async () => {
    useTenants.mockReturnValue({
      data: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: tenantsRefetch,
    })

    renderPage()
    await waitForHealthy()

    expect(screen.getByText('No tenant activity yet.')).toBeInTheDocument()
  })

  it('does not render stale ok rows as green no-action under the stale header', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      }),
    })

    renderPage()
    await waitForHealthy()

    const matrix = document.querySelector('#dashboard-services')
    expect(screen.getByText('Health unavailable')).toBeInTheDocument()
    expect(matrix?.textContent).not.toContain('No action')
    expect(matrix?.innerHTML).not.toContain('bg-emerald-100')
    expect(screen.queryByText('ok')).toBeNull()
    expect(screen.getAllByText('unknown').length).toBeGreaterThan(0)
  })

  it('manual refresh refetches health, summary and tenants', async () => {
    renderPage()
    await waitForHealthy()

    const healthCalls = fetchHealth.mock.calls.length
    const summaryCalls = edenGet.mock.calls.length

    fireEvent.click(screen.getByRole('button', { name: /refresh dashboard/i }))

    await waitFor(() => {
      expect(fetchHealth.mock.calls.length).toBeGreaterThan(healthCalls)
      expect(edenGet.mock.calls.length).toBeGreaterThan(summaryCalls)
      expect(tenantsRefetch).toHaveBeenCalled()
    })
  })
})
