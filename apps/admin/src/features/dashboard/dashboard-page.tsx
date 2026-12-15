import { getCurrentTenantSlug } from '@/lib/tenant-storage'
import { isValidTenantSlug } from '@/lib/tenant-slug'
import { useQuery } from '@tanstack/react-query'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { useTenants } from '@/features/tenants/api'
import { hasGlobalAdminAccess } from '@/lib/admin-role'
import { useSession } from '@/lib/auth-client'
import { edenGet } from '@/lib/eden-client'
import {
  validateDashboardSummary,
  buildIssueRows,
  buildNextActions,
  buildServiceRows,
  formatRelativeTime,
  formatSlowestServiceLabel,
  getStatusBadgeVariant,
  getServiceAction,
  getStatusTone,
  summarizeAssetUsage,
  summarizeContent,
  summarizeServices,
  summarizeTenants,
  summarizeWebhooks,
  type DashboardSummary,
  type HealthStatus,
} from './dashboard-model'
import {
  ContentUsageCard,
  DashboardErrorBanners,
  DashboardHeader,
  DependencyCoverageCard,
  IssuesCard,
  ReadinessScoreCard,
  SystemPulseCard,
  TenantCardSkeleton,
  TenantFleetCard,
} from './components/overview-cards'
import {
  DeliveryIssuesCard,
  NextActionsCard,
  OpsSummaryCard,
  RecentErrorsCard,
  UsageDetailCard,
} from './components/summary-cards'
import { ServiceMatrixCard } from './components/service-matrix-card'
import { TenantFleetSection } from './components/tenant-fleet-section'

function useHealth() {
  return useQuery<HealthStatus>({
    queryKey: ['health'],
    meta: { dashboardReuseMs: 30_000 },
    queryFn: async ({ signal }) => {
      const res = await fetch('/api/health', { signal })
      if (!res.ok) {
        throw new Error('Failed to fetch health status')
      }
      return res.json()
    },
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
  })
}

function useDashboardSummary(tenantSlug: string | null, actorId: unknown) {
  return useQuery<DashboardSummary>({
    meta: typeof actorId === 'string' && actorId ? { dashboardReuseMs: 60_000, dashboardSummary: true } : undefined,
    queryKey: ['dashboard', 'summary', tenantSlug, actorId],
    queryFn: ({ signal }) =>
      edenGet<DashboardSummary>('/admin/system/dashboard', { signal, tenantSlug }).then(
        validateDashboardSummary
      ),
    staleTime: 60 * 1000,
    refetchInterval: 60 * 1000,
  })
}

export function DashboardPage({ actorId }: { actorId?: unknown } = {}) {
  const { data: session } = useSession()
  // `/admin/tenants/new` is guarded by hasGlobalAdminAccess in its route;
  // only offer the empty-fleet action to users who would pass that guard.
  const canCreateTenant = hasGlobalAdminAccess(session?.user && 'role' in session.user ? session.user.role : undefined)
  const storedSlug = getCurrentTenantSlug()
  const tenantSlug = isValidTenantSlug(storedSlug) ? storedSlug : null
  const {
    data: cachedTenants,
    isLoading: tenantsLoading,
    error: tenantsError,
    refetch: refetchTenants,
    isFetching: tenantsFetching,
  } = useTenants(true, { refetchInterval: 60 * 1000 })
  const {
    data: cachedHealth,
    isLoading: healthLoading,
    error: healthError,
    refetch: refetchHealth,
    isFetching: healthFetching,
  } = useHealth()
  const {
    data: cachedSummary,
    isLoading: summaryLoading,
    error: summaryError,
    refetch: refetchSummary,
    isFetching: summaryFetching,
  } = useDashboardSummary(tenantSlug, actorId)

  // React Query retains the last successful response when a refresh fails.
  const dashboardSummary = summaryError ? undefined : cachedSummary
  const tenants = tenantsError ? undefined : cachedTenants
  const health = healthError ? undefined : cachedHealth
  const serviceRows = buildServiceRows(health)
  const sampleTime = Date.parse(health?.timestamp ?? '')
  const staleHealth =
    !!health && (!Number.isFinite(sampleTime) || Math.abs(Date.now() - sampleTime) > 120_000)
  const inconsistentHealth =
    health?.status !== 'ok' && serviceRows.every((row) => row.status === 'ok')
  const services = summarizeServices(
    serviceRows,
    !!healthError || staleHealth || inconsistentHealth
  )
  const effectiveStatus =
    services.degradedServices.some((row) => row.status === 'error') ||
    health?.status === 'unhealthy'
      ? 'unhealthy'
      : services.degradedServices.length
        ? 'degraded'
        : health?.status
  const tenantsSummary = summarizeTenants(tenants)
  const content = summarizeContent(dashboardSummary?.stats)
  const webhooks = summarizeWebhooks(dashboardSummary?.webhooks)
  const assets = summarizeAssetUsage(dashboardSummary?.assets)

  const staleTelemetryIssues = [
    summaryError || (dashboardSummary && (!content.available || !webhooks.available)),
    healthError || (health && !services.available),
    tenantsError,
  ].filter(Boolean).length
  const loading = healthLoading || summaryLoading || tenantsLoading
  const telemetryIncomplete =
    loading ||
    staleTelemetryIssues > 0 ||
    !services.available ||
    !content.available ||
    !webhooks.available ||
    !tenantsSummary.available

  const isRefreshing = Boolean(healthFetching || summaryFetching || tenantsFetching)
  const refreshDashboard = () => {
    void Promise.allSettled([refetchHealth(), refetchSummary(), refetchTenants?.()])
  }
  const openIssueCount =
    services.degradedServices.length +
    tenantsSummary.tenantRiskCount +
    webhooks.failedWebhooks +
    webhooks.pendingWebhooks +
    staleTelemetryIssues

  const issueRows = buildIssueRows({
    degradedServices: services.degradedServices,
    failedWebhooks: webhooks.failedWebhooks,
    staleTelemetryIssues,
  })
  const nextActions = buildNextActions({
    degradedServices: services.degradedServices,
    failedWebhooks: webhooks.failedWebhooks,
    pendingWebhooks: webhooks.pendingWebhooks,
    tenantRiskCount: tenantsSummary.tenantRiskCount,
    staleTelemetryIssues,
  })

  const freshnessLabel = staleHealth ? 'Out of date' : formatRelativeTime(health?.timestamp)


  return (
    <>
      <AuthPageHeader />

      <Main className='flex min-w-0 flex-1 scroll-mt-20 flex-col gap-4 tabular-nums sm:gap-6'>
        <DashboardHeader
          freshnessLabel={freshnessLabel}
          healthStale={staleHealth || !!healthError}
          version={health?.version}
          onRefresh={refreshDashboard}
          isRefreshing={isRefreshing}
        />

        {tenantSlug && (
          <p className='text-sm wrap-anywhere'>
            Content, media and webhook totals for <strong>{tenantSlug}</strong>
          </p>
        )}
        <DashboardErrorBanners healthError={healthError} summaryError={summaryError} />
        <nav aria-label='Dashboard sections' className='flex flex-wrap gap-x-5 text-sm font-medium'>
          <a className='py-2 underline underline-offset-4' href='#dashboard-workspaces'>
            Find a workspace
          </a>
          <a className='py-2 underline underline-offset-4' href='#dashboard-services'>
            Service checks
          </a>
          <a className='py-2 underline underline-offset-4' href='#dashboard-delivery'>
            Webhook delivery
          </a>
        </nav>
        <div className='grid gap-3 sm:grid-cols-2 xl:grid-cols-3 [&>[data-slot=card]]:gap-2 [&>[data-slot=card]]:py-4 [&>[data-slot=card]]:shadow-none [&_[data-slot=card-header]]:px-4 [&_[data-slot=card-content]]:px-4'>
          <ReadinessScoreCard
            loading={healthLoading}
            services={services}
            serviceCount={serviceRows.length}
          />
          <SystemPulseCard loading={healthLoading} status={effectiveStatus} services={services} />
          <DependencyCoverageCard
            loading={healthLoading}
            available={services.available}
            healthyServices={services.healthyServices}
            serviceCount={serviceRows.length}
          />
          <ContentUsageCard loading={summaryLoading} content={content} />
          <IssuesCard
            loading={loading}
            openIssueCount={openIssueCount}
            webhooks={webhooks}
            degradedServicesCount={services.degradedServices.length}
            infraAvailable={services.available}
            telemetryIncomplete={telemetryIncomplete}
          />
          <TenantFleetCard loading={tenantsLoading} tenants={tenantsSummary} />
        </div>

        <div
          className='grid grid-cols-1 scroll-mt-20 gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,0.9fr)]'
        >
          <ServiceMatrixCard
            serviceRows={serviceRows}
            degradedServicesCount={services.degradedServices.length}
            healthLoading={healthLoading}
            telemetryAvailable={services.available}
            getStatusTone={getStatusTone}
            getStatusBadgeVariant={getStatusBadgeVariant}
            getServiceAction={getServiceAction}
          />

          <div className='order-first grid gap-4 xl:order-last'>
            <NextActionsCard
              loading={healthLoading || summaryLoading || tenantsLoading}
              openIssueCount={openIssueCount}
              telemetryIncomplete={telemetryIncomplete}
              actions={nextActions}
              onRefresh={refreshDashboard}
              refreshing={isRefreshing}
            />
            <OpsSummaryCard
              freshnessLabel={freshnessLabel}
              healthStale={staleHealth || !!healthError}
              slowestLabel={formatSlowestServiceLabel(services.slowestService)}
              content={content}
              openIssueCount={openIssueCount}
              tenants={tenantsSummary}
              telemetryIncomplete={telemetryIncomplete}
            />
          </div>
        </div>

        <div
          className='grid grid-cols-1 scroll-mt-20 gap-4 lg:grid-cols-3'
        >
          <UsageDetailCard loading={summaryLoading} content={content} />
          <DeliveryIssuesCard loading={summaryLoading} webhooks={webhooks} />
          {!loading && <RecentErrorsCard issueRows={issueRows} />}
        </div>

        <TenantFleetSection
          tenants={tenants}
          topTenants={tenantsSummary.topTenants}
          tenantsLoading={tenantsLoading}
          tenantsError={tenantsError}
          totalMediaBytes={assets.totalMediaBytes}
          totalMediaAssets={assets.totalMediaAssets}
          assetUsageLoading={summaryLoading}
          assetUsageUnavailable={!assets.available}
          assetUsageByTenantId={assets.assetUsageByTenantId}
          assetUsageTenantId={assets.scopeTenantId}
          canCreateTenant={canCreateTenant}
          TenantCardSkeleton={TenantCardSkeleton}
        />
      </Main>
    </>
  )
}
