import { useQuery } from '@tanstack/react-query'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { setCurrentTenantSlug, useTenants } from '@/features/tenants/api'
import { edenGet } from '@/lib/eden-client'
import { buildTenantAdminUrl } from '@/lib/tenant-route'
import {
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
    queryFn: async () => {
      const res = await fetch('/api/health')
      if (!res.ok) {
        throw new Error('Failed to fetch health status')
      }
      return res.json()
    },
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
  })
}

function useDashboardSummary() {
  return useQuery<DashboardSummary>({
    queryKey: ['dashboard', 'summary'],
    queryFn: ({ signal }) => edenGet<DashboardSummary>('/admin/system/dashboard', { signal }),
    staleTime: 60 * 1000,
    refetchInterval: 60 * 1000,
  })
}

export function DashboardPage() {
  const { data: tenants, isLoading: tenantsLoading, error: tenantsError } = useTenants()
  const { data: health, isLoading: healthLoading, error: healthError } = useHealth()
  const {
    data: dashboardSummary,
    isLoading: summaryLoading,
    error: summaryError,
  } = useDashboardSummary()

  const serviceRows = buildServiceRows(health)
  const services = summarizeServices(serviceRows)
  const tenantsSummary = summarizeTenants(tenants)
  const content = summarizeContent(dashboardSummary?.stats)
  const webhooks = summarizeWebhooks(dashboardSummary?.webhooks)
  const assets = summarizeAssetUsage(dashboardSummary?.assets)

  const staleTelemetryIssues = [summaryError, healthError].filter(Boolean).length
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

  const freshnessLabel = formatRelativeTime(health?.timestamp)

  const openTenantWorkspace = (tenantSlug: string) => {
    setCurrentTenantSlug(tenantSlug)
    window.location.assign(buildTenantAdminUrl(tenantSlug))
  }

  return (
    <>
      <AuthPageHeader />

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <DashboardHeader freshnessLabel={freshnessLabel} version={health?.version} />

        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
          <ReadinessScoreCard
            loading={healthLoading}
            services={services}
            serviceCount={serviceRows.length}
          />
          <SystemPulseCard
            loading={healthLoading}
            status={health?.status}
            services={services}
          />
          <DependencyCoverageCard
            loading={healthLoading}
            healthyServices={services.healthyServices}
            serviceCount={serviceRows.length}
          />
          <ContentUsageCard loading={summaryLoading} content={content} />
          <IssuesCard
            loading={summaryLoading}
            openIssueCount={openIssueCount}
            webhooks={webhooks}
            degradedServicesCount={services.degradedServices.length}
          />
          <TenantFleetCard loading={tenantsLoading} tenants={tenantsSummary} />
        </div>

        <DashboardErrorBanners healthError={healthError} summaryError={summaryError} />

        <div className='grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,0.9fr)]'>
          <ServiceMatrixCard
            serviceRows={serviceRows}
            degradedServicesCount={services.degradedServices.length}
            healthLoading={healthLoading}
            getStatusTone={getStatusTone}
            getStatusBadgeVariant={getStatusBadgeVariant}
            getServiceAction={getServiceAction}
          />

          <div className='grid gap-4'>
            <OpsSummaryCard
              freshnessLabel={freshnessLabel}
              slowestLabel={formatSlowestServiceLabel(services.slowestService)}
              content={content}
              openIssueCount={openIssueCount}
              tenants={tenantsSummary}
            />
            <NextActionsCard
              loading={healthLoading}
              openIssueCount={openIssueCount}
              actions={nextActions}
            />
          </div>
        </div>

        <div className='grid gap-4 lg:grid-cols-3'>
          <UsageDetailCard loading={summaryLoading} content={content} />
          <DeliveryIssuesCard loading={summaryLoading} webhooks={webhooks} />
          <RecentErrorsCard issueRows={issueRows} />
        </div>

        <TenantFleetSection
          tenants={tenants}
          topTenants={tenantsSummary.topTenants}
          tenantsLoading={tenantsLoading}
          tenantsError={tenantsError}
          totalTenantUsers={tenantsSummary.totalTenantUsers}
          totalMediaBytes={assets.totalMediaBytes}
          totalMediaAssets={assets.totalMediaAssets}
          assetUsageLoading={summaryLoading}
          assetUsageByTenantId={assets.assetUsageByTenantId}
          openTenantWorkspace={openTenantWorkspace}
          TenantCardSkeleton={TenantCardSkeleton}
        />
      </Main>
    </>
  )
}
