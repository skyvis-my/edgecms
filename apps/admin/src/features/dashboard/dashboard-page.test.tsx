import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenGet = vi.fn()
const useTenants = vi.fn()
const fetchHealth = vi.fn()
const useSessionRole = vi.fn(() => 'superadmin')

vi.mock('@/components/layout/auth-page-header', () => ({
  AuthPageHeader: () => <div data-testid='auth-header' />,
}))

vi.mock('@/lib/eden-client', () => ({
  edenGet: (path: string, options: unknown) =>
    (globalThis as { __edenGet: typeof edenGet }).__edenGet(path, options),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: (globalThis as { __useSessionRole: typeof useSessionRole }).__useSessionRole()
      ? {
          user: {
            role: (globalThis as { __useSessionRole: typeof useSessionRole }).__useSessionRole(),
          },
        }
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

const DEGRADED = {
  status: 'degraded',
  timestamp: new Date(Date.now() - 60 * 1000).toISOString(),
  subsystems: {
    database: { status: 'ok', latencyMs: 240 },
    cache: { status: 'missing' },
    media: { status: 'error', latencyMs: 900 },
    assets: 'ok',
    scheduler: 'ok',
    webhooks: { status: 'error' },
  },
}

const SUMMARY = {
  stats: { collections: 4, entries: 20, publishedEntries: 15 },
  webhooks: { total: 5, enabled: 4, failed: 0, pending: 0, delivered: 4 },
  assets: { tenantId: 't1', assetCount: 7, totalBytes: 2048 },
}

const DEGRADED_SUMMARY = {
  stats: { collections: 2, entries: 10, publishedEntries: 4 },
  webhooks: { total: 6, enabled: 5, failed: 2, pending: 3, delivered: 1 },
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

async function waitForDashboard() {
  await waitFor(() => {
    expect(screen.getByText('4 collections, 75% published')).toBeInTheDocument()
  })
}

describe('DashboardPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSessionRole.mockReturnValue('superadmin')
    globalThis.fetch = fetchHealth as unknown as typeof fetch
    fetchHealth.mockResolvedValue({ ok: true, json: async () => HEALTHY })
    edenGet.mockResolvedValue(SUMMARY)
    useTenants.mockReturnValue({
      data: [makeTenant(), makeTenant({ id: 't2', name: 'Beta', slug: 'beta', userCount: 9 })],
      isLoading: false,
      error: null,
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

  it('renders the healthy command center', async () => {
    renderPage()
    await waitForDashboard()

    expect(screen.getByTestId('auth-header')).toBeInTheDocument()
    expect(screen.getByText('Infrastructure Command Center')).toBeInTheDocument()
    expect(screen.getByText('API 0.2.0')).toBeInTheDocument()
    expect(screen.getByText(/^Health \d+s ago$/)).toBeInTheDocument()
    expect(screen.getByText('Stable')).toBeInTheDocument()
    expect(screen.getAllByText('ok')).toHaveLength(6)

    expect(screen.getByText('100')).toBeInTheDocument()
    expect(screen.getByText('Production ready based on 6 edge bindings')).toBeInTheDocument()
    expect(screen.getByText('6 healthy, 0 need attention')).toBeInTheDocument()
    expect(screen.getByText('6/6')).toBeInTheDocument()
    expect(screen.getByText('4 collections, 75% published')).toBeInTheDocument()
    expect(
      screen.getByText('15 published entries across 4 collections. Publish coverage: 75%.')
    ).toBeInTheDocument()
    expect(screen.getByText('0 failed webhooks, 0 pending, 0 infra flagged')).toBeInTheDocument()
    expect(screen.getByText('100% active across 2 tenants, 12 users')).toBeInTheDocument()
    expect(screen.getByText('D1 database 12ms')).toBeInTheDocument()
    expect(screen.getByText('15 (75%)')).toBeInTheDocument()
    expect(screen.getByText('4/5')).toBeInTheDocument()
    expect(screen.getAllByText('2.0 KB / 7 assets').length).toBe(2)
    expect(screen.queryByText('0 B / 0 assets')).toBeNull()
    // Summary loaded for t1/Acme only: Beta is out of scope and must not
    // repeat "unavailable"; the header names the single summary scope once.
    expect(screen.queryByText('Media usage unavailable')).toBeNull()
    expect(
      screen.getByText(/Media totals cover only Acme \(acme\)/)
    ).toBeInTheDocument()
    expect(screen.getAllByText('Clear').length).toBe(2)
    expect(screen.getByText('None')).toBeInTheDocument()

    for (const title of [
      'Readiness Score',
      'System Pulse',
      'Dependency Coverage',
      'Content Usage',
      'Issues & Errors',
      'Tenant Fleet',
      'Service Matrix',
      'Ops Summary',
      'Next Actions',
      'Usage Detail',
      'Delivery Issues',
      'Recent Errors',
      'Tenant Workspaces',
      'Largest workspaces by users',
    ]) {
      expect(screen.getByText(title)).toBeInTheDocument()
    }

    expect(screen.getByText('No infra action required')).toBeInTheDocument()
    expect(screen.getByText('No current errors')).toBeInTheDocument()
    expect(screen.queryByText('Webhook delivery failures')).toBeNull()
    expect(screen.queryByText('Telemetry unavailable')).toBeNull()
    expect(
      screen.queryByText('Failed to fetch content usage stats. Usage telemetry may be stale.')
    ).toBeNull()
  })

  it('flags pending workspaces and withholds partial user counts', async () => {
    useTenants.mockReturnValue({
      data: [makeTenant({ status: 'pending', userCount: undefined }), makeTenant({ id: 't2', slug: 'beta', status: 'disabled' })],
      isLoading: false,
      error: null,
    })
    renderPage()
    expect(await screen.findByText('1 workspace pending activation.')).toBeInTheDocument()
    expect(screen.getByText(/across 2 tenants, user total unavailable/)).toBeInTheDocument()
  })

  it('lists degraded bindings, webhook pressure without flagging suspended tenants', async () => {
    fetchHealth.mockResolvedValue({ ok: true, json: async () => DEGRADED })
    edenGet.mockResolvedValue(DEGRADED_SUMMARY)
    useTenants.mockReturnValue({
      data: [
        makeTenant(),
        makeTenant({ id: 't2', name: 'Beta', slug: 'beta', status: 'suspended', userCount: 9 }),
      ],
      isLoading: false,
      error: null,
    })

    renderPage()
    await waitFor(() =>
      expect(screen.getByText('2 failed webhooks, 3 pending, 3 infra flagged')).toBeInTheDocument()
    )

    expect(screen.queryByRole('link', { name: 'Open Beta' })).toBeNull()
    expect(screen.getByText('Unhealthy')).toBeInTheDocument()
    expect(screen.getByText('Action required based on 6 edge bindings')).toBeInTheDocument()
    expect(screen.getByText('3 healthy, 3 need attention')).toBeInTheDocument()
    expect(screen.getByText('3/6')).toBeInTheDocument()
    expect(screen.getByText('Media bucket 900ms')).toBeInTheDocument()
    expect(screen.getByText('2 collections, 40% published')).toBeInTheDocument()
    expect(screen.getByText('4 (40%)')).toBeInTheDocument()
    expect(screen.getByText('5/6')).toBeInTheDocument()
    expect(screen.getByText('Review')).toBeInTheDocument()
    expect(screen.getByText('8')).toBeInTheDocument()
    expect(screen.getByText('8 open')).toBeInTheDocument()
    expect(screen.getByText('None')).toBeInTheDocument()
    expect(screen.getByText('50% active across 2 tenants, 12 users')).toBeInTheDocument()
    expect(screen.getByText('1m ago')).toBeInTheDocument()

    expect(screen.getByText('KV cache: Bind resource')).toBeInTheDocument()
    expect(screen.getByText('CACHE reports missing. Low-latency cached reads.')).toBeInTheDocument()
    expect(screen.getByText('Media bucket: Inspect worker logs')).toBeInTheDocument()
    expect(screen.getByText('MEDIA reports error. Original uploaded media.')).toBeInTheDocument()
    expect(screen.getByText('Webhook queue: Inspect worker logs')).toBeInTheDocument()
    expect(
      screen.getByText('WEBHOOK_QUEUE reports error. Async webhook fan-out.')
    ).toBeInTheDocument()
    expect(screen.getByText('Webhook delivery failures')).toBeInTheDocument()
    expect(
      screen.getByText('Review the latest failure at 2 webhook destinations.')
    ).toBeInTheDocument()
    expect(screen.getByText('Webhook deliveries pending')).toBeInTheDocument()
    expect(
      screen.getByText('Delivery is pending for 3 webhook destinations.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Tenant access review')).toBeNull()

    expect(screen.getByText('Webhook failures')).toBeInTheDocument()
    expect(screen.getByText('Latest delivery failed for 2 destinations')).toBeInTheDocument()
    expect(screen.queryByText('Telemetry unavailable')).toBeNull()
    expect(screen.queryByText('Telemetry fetch errors')).toBeNull()
    expect(
      screen.queryByText('Failed to fetch content usage stats. Usage telemetry may be stale.')
    ).toBeNull()
  })

  it('flags unknown bindings and telemetry loss when the health probe fails', async () => {
    fetchHealth.mockResolvedValue({ ok: false })

    renderPage()
    await waitFor(() =>
      expect(
        screen.getByText('Failed to fetch system health. The API may be unavailable.')
      ).toBeInTheDocument()
    )

    expect(screen.getByText('Unknown')).toBeInTheDocument()
    expect(screen.getByText('Health No health sample yet')).toBeInTheDocument()
    expect(screen.getByText('No health sample yet')).toBeInTheDocument()
    expect(screen.getAllByText('Health telemetry unavailable').length).toBeGreaterThan(0)
    expect(screen.queryByText('0 healthy, 6 need attention')).toBeNull()
    expect(screen.getByText('—/6')).toBeInTheDocument()
    expect(screen.getByText('No latency samples')).toBeInTheDocument()
    expect(
      screen.getByText('0 failed webhooks, 0 pending, infra telemetry unavailable')
    ).toBeInTheDocument()
    expect(screen.getByText('1 to address')).toBeInTheDocument()
    expect(screen.queryByText('D1 database: Refresh health')).toBeNull()
    expect(screen.getAllByText('Telemetry unavailable').length).toBeGreaterThan(0)
    expect(screen.getByText('1 dashboard data source failed to load.')).toBeInTheDocument()
    expect(screen.getByText('Telemetry fetch errors')).toBeInTheDocument()
    expect(screen.getByText('1 dashboard source unavailable')).toBeInTheDocument()
    expect(screen.getAllByText('Probe only').length).toBe(6)
    expect(screen.getByText('Insufficient telemetry — readiness unknown')).toBeInTheDocument()
    expect(screen.queryByText('Action required based on 6 edge bindings')).toBeNull()
  })

  it('overrides a healthy headline when one binding fails', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        subsystems: { ...HEALTHY.subsystems, cache: 'error' },
      }),
    })
    renderPage()
    await screen.findByText('KV cache: Inspect worker logs')
    expect(screen.queryByText('Stable')).toBeNull()
    expect(screen.getByText('Action required based on 6 edge bindings')).toBeInTheDocument()
  })

  it('suppresses all clear and totals for an old sample', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        timestamp: new Date(Date.now() - 300_000).toISOString(),
      }),
    })
    renderPage()
    await waitForDashboard()
    expect(screen.queryByText('Stable')).toBeNull()
    expect(screen.queryByText('All clear')).toBeNull()
    expect(screen.queryByText('1 open')).toBeNull()
  })

  it('rejects an otherwise healthy sample from the future', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({ ...HEALTHY, timestamp: new Date(Date.now() + 300_000).toISOString() }),
    })
    renderPage()
    await waitForDashboard()
    expect(screen.queryByText('Stable')).toBeNull()
    expect(screen.queryByText('All clear')).toBeNull()
  })

  it('never marks a missing or unknown binding as production ready', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        status: 'degraded',
        subsystems: { ...HEALTHY.subsystems, cache: 'missing' },
      }),
    })
    renderPage()
    await screen.findByText('KV cache: Bind resource')
    const target = screen.getAllByRole('link', { name: 'Review service checks' })[0]
    expect(target).toHaveAttribute('href', '#dashboard-services')
    expect(document.querySelector('#dashboard-services')).toHaveTextContent('Service Matrix')
    expect(screen.queryByText(/Production ready/)).toBeNull()
  })

  it('pins dashboard totals to the same workspace as the cache key', async () => {
    localStorage.setItem('edgecms:active-tenant', 'acme')
    try {
      renderPage()
      await waitForDashboard()
      expect(edenGet).toHaveBeenCalledWith(
        '/admin/system/dashboard',
        expect.objectContaining({ tenantSlug: 'acme' })
      )
    } finally {
      localStorage.removeItem('edgecms:active-tenant')
    }
  })

  it('names the global partition when the summary scope is not a fleet tenant', async () => {
    edenGet.mockResolvedValue({
      ...SUMMARY,
      assets: { tenantId: 'global', assetCount: 7, totalBytes: 2048 },
    })

    renderPage()
    await waitForDashboard()

    expect(screen.getByText(/Media totals cover only global storage/)).toBeInTheDocument()
    // Header badge is the only numeric media total; no tenant card claims it.
    expect(screen.getAllByText('2.0 KB / 7 assets')).toHaveLength(1)
  })

  it('offers tenant creation on an empty fleet only to global admins', async () => {
    useTenants.mockReturnValue({ data: [], isLoading: false, error: null })

    renderPage()
    await waitForDashboard()

    const link = screen.getByRole('link', { name: /create tenant/i })
    expect(link).toHaveAttribute('href', '/admin/tenants/new')
  })

  it('hides tenant creation on an empty fleet from non-admin users', async () => {
    useSessionRole.mockReturnValue('editor')
    useTenants.mockReturnValue({ data: [], isLoading: false, error: null })

    renderPage()
    await waitForDashboard()

    expect(screen.getByText(/No tenants found/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /create tenant/i })).toBeNull()
  })

  it('fails closed on tenant creation while the session is pending', async () => {
    useSessionRole.mockReturnValue(undefined)
    useTenants.mockReturnValue({ data: [], isLoading: false, error: null })

    renderPage()
    await waitForDashboard()

    expect(screen.queryByRole('link', { name: /create tenant/i })).toBeNull()
  })

  it('does not offer tenant creation when the fleet is not empty', async () => {
    renderPage()
    await waitForDashboard()

    expect(screen.queryByRole('link', { name: /create tenant/i })).toBeNull()
  })


  it('shows telemetry unavailable instead of false zeros when summary fails', async () => {
    edenGet.mockRejectedValue(new Error('summary down'))

    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Content telemetry unavailable')).toBeInTheDocument()
    )

    expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0)
    expect(screen.queryByText('0 collections, 0% published')).toBeNull()
    expect(screen.queryByText('0/0')).toBeNull()
    expect(screen.getByText('Webhook telemetry unavailable, 0 infra flagged')).toBeInTheDocument()
    // Unavailable is stated once (fleet header), not repeated per tenant card.
    expect(screen.getAllByText('Media usage unavailable')).toHaveLength(1)
    expect(screen.queryByText('0 B / 0 assets')).toBeNull()
    expect(screen.getByText('Review')).toBeInTheDocument()
    expect(screen.queryByText('No infra action required')).toBeNull()
    expect(screen.getAllByText('Telemetry unavailable').length).toBeGreaterThan(0)
    expect(screen.getByText('1 to address')).toBeInTheDocument()
  })

  it('shows telemetry unavailable instead of all clear when tenants fail', async () => {
    useTenants.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('tenants down'),
    })

    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Tenant telemetry unavailable')).toBeInTheDocument()
    )

    expect(screen.queryByText('No infra action required')).toBeNull()
    expect(screen.queryByText('No current errors')).toBeNull()
    expect(screen.queryByText('0% active across 0 tenants, 0 users')).toBeNull()
    expect(screen.getAllByText('Telemetry unavailable').length).toBeGreaterThan(0)
    expect(screen.queryByText('Tenant access review')).toBeNull()
  })

  it('shows unknown readiness instead of a fabricated score when health fails', async () => {
    fetchHealth.mockResolvedValue({ ok: false })

    renderPage()
    await waitFor(() =>
      expect(screen.getByText('Insufficient telemetry — readiness unknown')).toBeInTheDocument()
    )

    expect(screen.getAllByText('—')).toHaveLength(2)
    expect(screen.queryByText('25')).toBeNull()
    expect(screen.queryByText('Action required based on 6 edge bindings')).toBeNull()
    expect(screen.getAllByText('Health telemetry unavailable').length).toBeGreaterThan(0)
    expect(screen.getByText('—/6')).toBeInTheDocument()
  })

  it('refetches every dashboard source from the refresh button', async () => {
    const refetchTenants = vi.fn().mockResolvedValue(undefined)
    useTenants.mockReturnValue({
      data: [makeTenant()],
      isLoading: false,
      error: null,
      refetch: refetchTenants,
      isFetching: false,
    })

    renderPage()
    await waitForDashboard()

    const healthCalls = fetchHealth.mock.calls.length
    const summaryCalls = edenGet.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: /refresh dashboard/i }))

    await waitFor(() => {
      expect(fetchHealth.mock.calls.length).toBeGreaterThan(healthCalls)
      expect(edenGet.mock.calls.length).toBeGreaterThan(summaryCalls)
      expect(refetchTenants).toHaveBeenCalled()
    })
  })

  it('polls the tenant list every 60s from the dashboard observer', async () => {
    renderPage()
    await waitForDashboard()

    expect(useTenants).toHaveBeenCalledWith(true, { refetchInterval: 60_000 })
  })

  it('does not claim no tenant activity when the tenant list failed to load', async () => {
    useTenants.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('tenants down'),
    })

    renderPage()
    await waitForDashboard()

    expect(
      screen.getByText(/Tenant data unavailable — largest workspaces cannot be shown/)
    ).toBeInTheDocument()
    expect(screen.queryByText('No tenant activity yet.')).toBeNull()
  })

  it('keeps the no-activity empty text when the fleet is genuinely empty', async () => {
    useTenants.mockReturnValue({ data: [], isLoading: false, error: null })

    renderPage()
    await waitForDashboard()

    expect(screen.getByText('No tenant activity yet.')).toBeInTheDocument()
  })

  it('does not render stale ok rows as green no-action under the stale header', async () => {
    fetchHealth.mockResolvedValue({
      ok: true,
      json: async () => ({
        ...HEALTHY,
        timestamp: new Date(Date.now() - 300_000).toISOString(),
      }),
    })

    renderPage()
    await waitForDashboard()

    const matrix = document.querySelector('#dashboard-services')
    expect(screen.getAllByText('Telemetry unavailable').length).toBeGreaterThan(0)
    expect(matrix?.textContent).not.toContain('No action')
    expect(matrix?.innerHTML).not.toContain('bg-emerald-100')
    expect(screen.queryByText('ok')).toBeNull()
    expect(screen.getAllByText('unknown').length).toBeGreaterThan(0)
  })

  it('renders skeletons while every source is loading', () => {
    fetchHealth.mockReturnValue(new Promise(() => {}))
    edenGet.mockReturnValue(new Promise(() => {}))
    useTenants.mockReturnValue({ data: undefined, isLoading: true, error: null })

    const { container } = renderPage()

    expect(screen.getByText('Infrastructure Command Center')).toBeInTheDocument()
    expect(screen.getByText('No health sample yet')).toBeInTheDocument()
    expect(screen.queryByText('Stable')).toBeNull()
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0)
  })
})
