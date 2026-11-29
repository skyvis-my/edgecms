import '../../../test-utils/setup'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const edenGet = vi.fn()
const setCurrentTenantSlug = vi.fn()
const buildTenantAdminUrl = vi.fn((slug: string) => `/${slug}/dashboard`)
const useTenants = vi.fn()
const fetchHealth = vi.fn()

vi.mock('@/components/layout/auth-page-header', () => ({
  AuthPageHeader: () => <div data-testid='auth-header' />,
}))

vi.mock('@/lib/eden-client', () => ({
  edenGet: (path: string) => (globalThis as { __edenGet: typeof edenGet }).__edenGet(path),
}))

vi.mock('@/lib/tenant-route', () => ({
  buildTenantAdminUrl: (slug: string) =>
    (globalThis as { __buildTenantAdminUrl: typeof buildTenantAdminUrl }).__buildTenantAdminUrl(slug),
}))

vi.mock('@/features/tenants/api', () => ({
  setCurrentTenantSlug: (slug: string) =>
    (globalThis as { __setCurrentTenantSlug: typeof setCurrentTenantSlug }).__setCurrentTenantSlug(slug),
  useTenants: () => (globalThis as { __useTenants: typeof useTenants }).__useTenants(),
}))

Object.assign(globalThis, {
  __edenGet: edenGet,
  __buildTenantAdminUrl: buildTenantAdminUrl,
  __setCurrentTenantSlug: setCurrentTenantSlug,
  __useTenants: useTenants,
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
  timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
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
    globalThis.fetch = fetchHealth as unknown as typeof fetch
    fetchHealth.mockResolvedValue({ ok: true, json: async () => HEALTHY })
    edenGet.mockResolvedValue(SUMMARY)
    useTenants.mockReturnValue({
      data: [makeTenant(), makeTenant({ id: 't2', name: 'Beta', slug: 'beta', userCount: 9 })],
      isLoading: false,
      error: null,
    })
  })

  it('renders the healthy command center', async () => {
    renderPage()
    await waitForDashboard()

    expect(screen.getByTestId('auth-header')).toBeInTheDocument()
    expect(screen.getByText('Infrastructure Command Center')).toBeInTheDocument()
    expect(screen.getByText('API 0.2.0')).toBeInTheDocument()
    expect(screen.getByText(/^Health \d+s ago$/)).toBeInTheDocument()
    expect(screen.getByText('Stable')).toBeInTheDocument()
    expect(screen.getAllByText('ok').length).toBe(7)

    expect(screen.getByText('100')).toBeInTheDocument()
    expect(screen.getByText('Production ready based on 6 edge bindings')).toBeInTheDocument()
    expect(screen.getByText('6 healthy, 0 need attention')).toBeInTheDocument()
    expect(screen.getByText('6/6')).toBeInTheDocument()
    expect(screen.getByText('4 collections, 75% published')).toBeInTheDocument()
    expect(screen.getByText('15 published entries across 4 collections. Publish coverage: 75%.'))
      .toBeInTheDocument()
    expect(screen.getByText('0 failed webhook, 0 pending, 0 infra flagged')).toBeInTheDocument()
    expect(screen.getByText('100% active across 2 tenants, 12 users')).toBeInTheDocument()
    expect(screen.getByText('D1 database 12ms')).toBeInTheDocument()
    expect(screen.getByText('15 (75%)')).toBeInTheDocument()
    expect(screen.getByText('4/5')).toBeInTheDocument()
    expect(screen.getAllByText('2.0 KB / 7 assets').length).toBe(2)
    expect(screen.getByText('0 B / 0 assets')).toBeInTheDocument()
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
      'Most Active Tenants',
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

  it('lists degraded bindings, webhook pressure and tenant risk', async () => {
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
      expect(screen.getByText('2 failed webhook, 3 pending, 3 infra flagged')).toBeInTheDocument()
    )

    expect(screen.getByText('Degraded')).toBeInTheDocument()
    expect(screen.getByText('Action required based on 6 edge bindings')).toBeInTheDocument()
    expect(screen.getByText('3 healthy, 3 need attention')).toBeInTheDocument()
    expect(screen.getByText('3/6')).toBeInTheDocument()
    expect(screen.getByText('Media bucket 900ms')).toBeInTheDocument()
    expect(screen.getByText('2 collections, 40% published')).toBeInTheDocument()
    expect(screen.getByText('4 (40%)')).toBeInTheDocument()
    expect(screen.getByText('5/6')).toBeInTheDocument()
    expect(screen.getByText('Review')).toBeInTheDocument()
    expect(screen.getByText('9')).toBeInTheDocument()
    expect(screen.getByText('9 open')).toBeInTheDocument()
    expect(screen.getByText('1 non-active')).toBeInTheDocument()
    expect(screen.getByText('50% active across 2 tenants, 12 users')).toBeInTheDocument()
    expect(screen.getByText('5m ago')).toBeInTheDocument()

    expect(screen.getByText('KV cache: Bind resource')).toBeInTheDocument()
    expect(screen.getByText('CACHE reports missing. Low-latency cached reads.')).toBeInTheDocument()
    expect(screen.getByText('Media bucket: Inspect worker logs')).toBeInTheDocument()
    expect(screen.getByText('MEDIA reports error. Original uploaded media.')).toBeInTheDocument()
    expect(screen.getByText('Webhook queue: Inspect worker logs')).toBeInTheDocument()
    expect(screen.getByText('WEBHOOK_QUEUE reports error. Async webhook fan-out.')).toBeInTheDocument()
    expect(screen.getByText('Webhook delivery failures')).toBeInTheDocument()
    expect(screen.getByText('2 webhook destinations report failed last delivery.')).toBeInTheDocument()
    expect(screen.getByText('Webhook deliveries pending')).toBeInTheDocument()
    expect(screen.getByText('3 webhook destinations have delivery still pending.')).toBeInTheDocument()
    expect(screen.getByText('Tenant access review')).toBeInTheDocument()
    expect(screen.getByText('1 tenant workspaces are not active.')).toBeInTheDocument()
    expect(screen.getByText('Webhook failures')).toBeInTheDocument()
    expect(screen.getByText('2 destination last delivery failed')).toBeInTheDocument()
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
      expect(screen.getByText('Failed to fetch system health. The API may be unavailable.')).toBeInTheDocument()
    )

    expect(screen.getByText('Unknown')).toBeInTheDocument()
    expect(screen.getByText('Health No health sample yet')).toBeInTheDocument()
    expect(screen.getByText('No health sample yet')).toBeInTheDocument()
    expect(screen.getByText('0 healthy, 6 need attention')).toBeInTheDocument()
    expect(screen.getByText('0/6')).toBeInTheDocument()
    expect(screen.getByText('No latency samples')).toBeInTheDocument()
    expect(screen.getByText('0 failed webhook, 0 pending, 6 infra flagged')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.getByText('D1 database: Refresh health')).toBeInTheDocument()
    expect(screen.getByText('DB reports unknown. Tenant metadata and CMS records.')).toBeInTheDocument()
    expect(screen.getByText('Telemetry unavailable')).toBeInTheDocument()
    expect(screen.getByText('1 dashboard data source failed to load.')).toBeInTheDocument()
    expect(screen.getByText('Telemetry fetch errors')).toBeInTheDocument()
    expect(screen.getByText('1 dashboard source unavailable')).toBeInTheDocument()
    expect(screen.getAllByText('Probe only').length).toBe(6)
    expect(screen.getByText('Action required based on 6 edge bindings')).toBeInTheDocument()
  })

  it('opens a tenant workspace from the fleet list', async () => {
    renderPage()
    await waitForDashboard()

    fireEvent.click(screen.getAllByRole('button', { name: 'Open' })[1])

    expect(buildTenantAdminUrl).toHaveBeenCalledWith('beta')
    expect(setCurrentTenantSlug).toHaveBeenCalledWith('beta')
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
