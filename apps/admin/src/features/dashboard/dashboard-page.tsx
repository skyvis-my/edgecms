import { ActionControl } from './components/action-control'
import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  RefreshCw,
  ShieldCheck,
  Users,
} from 'lucide-react'
import { ErrorBanner } from '@/components/error-banner'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { ServiceMatrixCard } from './components/service-matrix-card'
import { TenantFleetSection } from './components/tenant-fleet-section'
import {
  validateDashboardSummary,
  buildIssueRows,
  buildNextActions,
  buildServiceRows,
  formatRelativeTime,
  formatSlowestServiceLabel,
  getEffectiveHealthStatus,
  getHealthStatusLabel,
  getServiceAction,
  getStatusBadgeVariant,
  getStatusTone,
  isHealthSampleStale,
  resolveOpenIssueCount,
  scoreToBarClass,
  summarizeAssetUsage,
  summarizeContent,
  summarizeServices,
  summarizeTenants,
  summarizeWebhooks,
  type DashboardSummary,
  type HealthStatus,
} from './dashboard-model'
import { useTenants } from '@/features/tenants/api'
import { hasGlobalAdminAccess } from '@/lib/admin-role'
import { useSession } from '@/lib/auth-client'
import { edenGet } from '@/lib/eden-client'
import { currentTenantQueryKey } from '@/lib/tenant-query-key'
import { cn } from '@/lib/utils'

function useHealth() {
  return useQuery<HealthStatus>({
    // Global worker health: intentionally NOT tenant-scoped.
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

function useDashboardSummary(actorId: unknown) {
  return useQuery<DashboardSummary>({
    meta: typeof actorId === 'string' && actorId ? { dashboardReuseMs: 60_000, dashboardSummary: true } : undefined,
    queryKey: currentTenantQueryKey('dashboard', 'summary', actorId),
    queryFn: ({ signal }) =>
      edenGet<DashboardSummary>('/admin/system/dashboard', { signal }).then(validateDashboardSummary),
    staleTime: 60 * 1000,
    refetchInterval: 60 * 1000,
  })
}

function formatCount(value: number | null) {
  return value === null ? '—' : value
}

function StatsCardSkeleton() {
  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <Skeleton className='h-4 w-24' />
        <Skeleton className='h-4 w-4' />
      </CardHeader>
      <CardContent>
        <Skeleton className='mb-1 h-7 w-16' />
        <Skeleton className='h-3 w-32' />
      </CardContent>
    </Card>
  )
}

function TenantCardSkeleton() {
  return (
    <Card>
      <CardHeader className='pb-3'>
        <Skeleton className='h-5 w-32' />
      </CardHeader>
      <CardContent className='space-y-2'>
        <Skeleton className='h-4 w-24' />
        <Skeleton className='h-4 w-20' />
        <Skeleton className='h-4 w-16' />
      </CardContent>
    </Card>
  )
}

export function DashboardPage({ actorId }: { actorId?: unknown } = {}) {
  const { data: session } = useSession()
  // `/admin/tenants/new` is guarded by hasGlobalAdminAccess in its route;
  // only offer the empty-fleet action to users who would pass that guard.
  const canCreateTenant = hasGlobalAdminAccess(session?.user && 'role' in session.user ? session.user.role : undefined)
  const tenantsQuery = useTenants(true, { refetchInterval: 60 * 1000 })
  const healthQuery = useHealth()
  const summaryQuery = useDashboardSummary(actorId)

  const { data: cachedTenants, isLoading: tenantsLoading, error: tenantsError } = tenantsQuery
  const { data: cachedHealth, isLoading: healthLoading, error: healthError } = healthQuery
  const { data: cachedSummary, isLoading: summaryLoading, error: summaryError } = summaryQuery

  const isRefreshing = healthQuery.isFetching || summaryQuery.isFetching || tenantsQuery.isFetching
  const handleRefresh = () => {
    void Promise.allSettled([healthQuery.refetch(), summaryQuery.refetch(), tenantsQuery.refetch()])
  }

  // React Query retains the last successful response when a refresh fails.
  const health = healthError ? undefined : cachedHealth
  const dashboardSummary = summaryError ? undefined : cachedSummary
  const tenants = tenantsError ? undefined : cachedTenants
  const serviceRows = buildServiceRows(health)
  const healthAvailable = health !== undefined
  const healthStale = !!healthError || isHealthSampleStale(health?.timestamp)
  const services = summarizeServices(serviceRows, {
    healthAvailable,
    stale: healthStale,
  })
  const effectiveStatus = healthStale ? undefined : getEffectiveHealthStatus(health, serviceRows)
  const pulseStatus = effectiveStatus
  const pulseTone =
    pulseStatus === 'ok'
      ? 'text-emerald-800 dark:text-emerald-300'
      : pulseStatus === 'unhealthy'
        ? 'text-red-800 dark:text-red-300'
        : pulseStatus === 'degraded'
          ? 'text-amber-800 dark:text-amber-300'
          : 'text-muted-foreground'
  const pulseSurface = cn(
    pulseStatus === 'ok' && 'border-emerald-600/30 bg-emerald-500/5',
    pulseStatus === 'unhealthy' && 'border-red-600/30 bg-red-500/5',
    pulseStatus === 'degraded' && 'border-amber-600/30 bg-amber-500/5'
  )
  const tenantsSummary = summarizeTenants(tenants)
  const content = summarizeContent(dashboardSummary?.stats)
  const webhooks = summarizeWebhooks(dashboardSummary?.webhooks)
  const assets = summarizeAssetUsage(dashboardSummary?.assets)

  const statsLoading = summaryLoading
  const webhooksLoading = summaryLoading
  const anyLoading = healthLoading || summaryLoading || tenantsLoading

  const staleTelemetryIssues = [summaryError, healthError, tenantsError].filter(Boolean).length
  const unavailableSources = [
    ...(healthAvailable || healthLoading ? [] : ['Health']),
    ...(dashboardSummary || summaryLoading ? [] : ['Content and webhook summary']),
    ...(tenants || tenantsLoading ? [] : ['Tenants']),
  ]
  const openIssueCount = resolveOpenIssueCount({
    countable: healthAvailable && !healthStale && tenantsSummary.available && webhooks.available,
    degradedCount: services.degradedServices.length,
    tenantRiskCount: tenantsSummary.tenantRiskCount,
    failedWebhooks: webhooks.failedWebhooks,
    pendingWebhooks: webhooks.pendingWebhooks,
    staleTelemetryIssues,
  })
  const nextActions = buildNextActions({
    degradedServices: services.degradedServices,
    failedWebhooks: webhooks.failedWebhooks,
    pendingWebhooks: webhooks.pendingWebhooks,
    tenantRiskCount: tenantsSummary.tenantRiskCount,
    unavailableSources,
    staleTelemetryIssues,
    healthAvailable,
    healthStale,
  })
  const primaryAction = nextActions[0]
  const PrimaryActionIcon = primaryAction?.icon
  const issueRows = buildIssueRows({
    degradedServices: healthAvailable ? services.degradedServices : [],
    failedWebhooks: webhooks.failedWebhooks,
    staleTelemetryIssues,
    unavailableSources,
    healthStale: healthStale && healthAvailable,
  })
  const freshnessLabel = formatRelativeTime(health?.timestamp)


  return (
    <>
      <AuthPageHeader />

      <Main className='flex min-w-0 flex-1 scroll-mt-20 flex-col gap-4 tabular-nums sm:gap-6'>
        <div className='flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between'>
          <div>
            <h1 className='text-2xl font-bold tracking-tight'>Infrastructure Command Center</h1>
            <p className='text-muted-foreground'>
              Health, bindings, tenant fleet, and delivery readiness for this EdgeCMS instance.
            </p>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            <Badge
              variant={!healthAvailable || healthStale ? 'destructive' : 'outline'}
              className='gap-1'
            >
              <RefreshCw className='h-3.5 w-3.5' />
              Health {freshnessLabel}
            </Badge>
            {health?.version && <Badge variant='secondary'>API {health.version}</Badge>}
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={isRefreshing ? undefined : handleRefresh}
              id='dashboard-refresh'
              aria-busy={isRefreshing}
              aria-disabled={isRefreshing}
              aria-label='Refresh dashboard'
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', isRefreshing && 'motion-safe:animate-spin')}
              />
              Refresh dashboard
            </Button>
          </div>
        </div>

        {!anyLoading &&
          (primaryAction && PrimaryActionIcon ? (
            <div
              className={cn(
                'flex items-start gap-3 rounded-md border p-3',
                primaryAction.severity === 'critical'
                  ? 'border-destructive/40'
                  : 'border-amber-500/40'
              )}
            >
              <PrimaryActionIcon className={cn('mt-0.5 h-4 w-4', primaryAction.tone)} />
              <div>
                <p className='text-xs font-semibold uppercase tracking-wide text-muted-foreground'>
                  Next action
                </p>
                <p className='text-sm font-medium'>{primaryAction.title}</p>
                <p className='text-sm text-muted-foreground'>{primaryAction.detail}</p>
                <ActionControl
                  actionKey={primaryAction.key}
                  onRefresh={handleRefresh}
                  refreshing={isRefreshing}
                />
              </div>
            </div>
          ) : (
            <div className='flex items-start gap-3 rounded-md border border-emerald-500/30 p-3'>
              <CheckCircle2 className='mt-0.5 h-4 w-4 text-emerald-500' />
              <div>
                <p className='text-sm font-medium'>No action required</p>
                <p className='text-sm text-muted-foreground'>
                  Every data source loaded and no binding, delivery, or tenant issue is open.
                </p>
              </div>
            </div>
          ))}

        {(healthError || summaryError) && (
          <div role='alert' className='grid gap-2'>
            {healthError && (
              <ErrorBanner message='Failed to fetch system health. The API may be unavailable.' />
            )}
            {summaryError && (
              <ErrorBanner message='Could not refresh content, webhook and media totals.' />
            )}
          </div>
        )}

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
          {healthLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Readiness Score</CardTitle>
                <ShieldCheck className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {healthAvailable ? (
                  <>
                    <div className='flex items-end gap-2'>
                      <div className='text-3xl font-bold'>{services.readinessScore}</div>
                      <span className='pb-1 text-sm text-muted-foreground'>/ 100</span>
                    </div>
                    <p className='mt-1 text-sm text-muted-foreground'>
                      {services.readinessLabel} based on {serviceRows.length} edge bindings
                      {healthStale ? ' · stale sample' : ''}
                    </p>
                    <div
                      role='meter'
                      aria-label='Readiness score'
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={services.readinessScore}
                      className='mt-3 h-2 rounded-full bg-muted'
                    >
                      <div
                        className={cn('h-2 rounded-full', scoreToBarClass(services.readinessScore))}
                        style={{ width: `${services.readinessScore}%` }}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className='text-3xl font-bold'>—</div>
                    <p className='mt-1 text-sm text-muted-foreground'>
                      Health unavailable — refresh to retry before trusting readiness.
                    </p>
                    <div className='mt-3 h-2 rounded-full bg-muted' />
                  </>
                )}
              </CardContent>
            </Card>
          )}

          {healthLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card className={pulseSurface}>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>System Pulse</CardTitle>
                <Activity aria-hidden className={cn('size-4', pulseTone)} />
              </CardHeader>
              <CardContent>
                <div className={cn('text-2xl font-bold', pulseTone)}>
                  {getHealthStatusLabel(pulseStatus)}
                </div>
                <p className='text-sm text-muted-foreground'>
                  {healthAvailable && !healthStale
                    ? `${services.healthyServices} healthy, ${services.degradedServices.length} ${services.degradedServices.length === 1 ? 'needs' : 'need'} attention${
                        services.unknownServices.length > 0
                          ? `, ${services.unknownServices.length} unknown`
                          : ''
                      }`
                    : 'Health data unavailable'}
                </p>
              </CardContent>
            </Card>
          )}

          {healthLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Dependency Coverage</CardTitle>
                <CheckCircle2 className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {healthAvailable ? (
                  <>
                    <div className='text-2xl font-bold'>
                      {services.healthyServices}/{serviceRows.length}
                    </div>
                    <p className='text-sm text-muted-foreground'>
                      {healthStale ? 'Last recorded binding checks' : 'Required Cloudflare bindings responding'}
                    </p>
                  </>
                ) : (
                  <>
                    <div className='text-2xl font-bold'>Unavailable</div>
                    <p className='text-sm text-muted-foreground'>Health data unavailable</p>
                  </>
                )}
              </CardContent>
            </Card>
          )}

          {statsLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Content Usage</CardTitle>
                <Database className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {content.available ? (
                  <>
                    <div className='flex items-end gap-2'>
                      <div className='text-2xl font-bold'>{content.totalEntries}</div>
                      <span className='pb-0.5 text-sm text-muted-foreground'>entries</span>
                    </div>
                    <p className='text-sm text-muted-foreground'>
                      {content.totalEntries === 0
                        ? `${content.collectionCount} collections, no entries yet`
                        : `${content.collectionCount} collections, ${content.publishCoverage}% published`}
                    </p>
                  </>
                ) : (
                  <>
                    <div className='text-2xl font-bold'>Unavailable</div>
                    <p className='text-sm text-muted-foreground'>Content stats unavailable</p>
                  </>
                )}
              </CardContent>
            </Card>
          )}

          {anyLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Issues & Errors</CardTitle>
                <AlertTriangle className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                <div className='flex items-center gap-2'>
                  <div className='text-2xl font-bold'>{formatCount(openIssueCount)}</div>
                  <Badge
                    variant={
                      openIssueCount === null
                        ? 'secondary'
                        : openIssueCount === 0
                          ? 'default'
                          : 'destructive'
                    }
                  >
                    {openIssueCount === null
                      ? 'Unknown'
                      : openIssueCount === 0
                        ? 'Clear'
                        : 'Review'}
                  </Badge>
                </div>
                <p className='text-sm text-muted-foreground'>
                  {openIssueCount === null
                    ? 'Counts incomplete — a data source is unavailable'
                    : `${formatCount(webhooks.failedWebhooks)} failed ${webhooks.failedWebhooks === 1 ? 'webhook' : 'webhooks'}, ${formatCount(webhooks.pendingWebhooks)} pending, ${services.degradedServices.length} infra flagged`}
                </p>
              </CardContent>
            </Card>
          )}

          {tenantsLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Tenant Fleet</CardTitle>
                <Users className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                {tenantsSummary.available ? (
                  <>
                    <div className='flex items-end gap-2'>
                      <div className='text-2xl font-bold'>{tenantsSummary.activeTenants}</div>
                      <span className='pb-0.5 text-sm text-muted-foreground'>active</span>
                    </div>
                    <p className='text-sm text-muted-foreground'>
                      {tenantsSummary.tenantCoverage}% active across {tenantsSummary.totalTenants}{' '}
                      tenants, {formatCount(tenantsSummary.totalTenantUsers)} users
                    </p>
                  </>
                ) : (
                  <>
                    <div className='text-2xl font-bold'>Unavailable</div>
                    <p className='text-sm text-muted-foreground'>Tenant data unavailable</p>
                  </>
                )}
              </CardContent>
            </Card>
          )}
        </div>

        <div
          className='grid grid-cols-1 scroll-mt-20 gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,0.9fr)]'
        >
          <ServiceMatrixCard
            serviceRows={serviceRows}
            degradedServicesCount={services.degradedServices.length}
            unknownServicesCount={services.unknownServices.length}
            healthAvailable={healthAvailable && !healthStale}
            healthLoading={healthLoading}
            getStatusTone={getStatusTone}
            getStatusBadgeVariant={getStatusBadgeVariant}
            getServiceAction={getServiceAction}
          />

          <div className='grid gap-4'>
            <Card>
              <CardHeader>
                <CardTitle className='text-base'>Ops Summary</CardTitle>
              </CardHeader>
              <CardContent className='space-y-4'>
                <div className='rounded-md border p-3'>
                  <div className='flex items-center justify-between gap-3'>
                    <span className='text-sm font-medium'>Freshness</span>
                    <Badge variant={!healthAvailable || healthStale ? 'destructive' : 'outline'}>
                      {freshnessLabel}
                    </Badge>
                  </div>
                  <p className='mt-1 text-sm text-muted-foreground'>
                    Health refetches every 60s; stale probes reduce trust in green status.
                  </p>
                </div>
                <div className='rounded-md border p-3'>
                  <div className='flex items-center justify-between gap-3'>
                    <span className='text-sm font-medium'>Slowest Probe</span>
                    <span className='text-sm'>
                      {formatSlowestServiceLabel(services.slowestService)}
                    </span>
                  </div>
                  <p className='mt-1 text-sm text-muted-foreground'>
                    D1 and KV probes are real operations; R2, assets, scheduler, and queue are
                    binding checks.
                  </p>
                </div>
                <div className='rounded-md border p-3'>
                  <div className='flex items-center justify-between gap-3'>
                    <span className='text-sm font-medium'>Usage</span>
                    <Badge variant={content.available ? 'outline' : 'secondary'}>
                      {content.available ? `${content.totalEntries} entries` : 'Unavailable'}
                    </Badge>
                  </div>
                  <p className='mt-1 text-sm text-muted-foreground'>
                    {content.available
                      ? `${content.publishedEntries} published entries across ${content.collectionCount} collections. Publish coverage: ${content.publishCoverage}%.`
                      : 'Content stats unavailable — volume cannot be shown.'}
                  </p>
                </div>
                <div className='rounded-md border p-3'>
                  <div className='flex items-center justify-between gap-3'>
                    <span className='text-sm font-medium'>Issue Load</span>
                    <Badge
                      variant={
                        openIssueCount === null
                          ? 'secondary'
                          : openIssueCount === 0
                            ? 'default'
                            : 'destructive'
                      }
                    >
                      {openIssueCount === null
                        ? 'Unknown'
                        : openIssueCount === 0
                          ? 'Clear'
                          : `${openIssueCount} open`}
                    </Badge>
                  </div>
                  <p className='mt-1 text-sm text-muted-foreground'>
                    {openIssueCount === null
                      ? 'Issue count is incomplete while a source is unavailable.'
                      : 'Includes degraded infra, unknown tenant states, webhook delivery issues, and telemetry fetch errors.'}
                  </p>
                </div>
                <div className='rounded-md border p-3'>
                  <div className='flex items-center justify-between gap-3'>
                    <span className='text-sm font-medium'>Unknown tenant states</span>
                    <Badge
                      variant={
                        tenantsSummary.tenantRiskCount === null
                          ? 'secondary'
                          : tenantsSummary.tenantRiskCount === 0
                            ? 'default'
                            : 'destructive'
                      }
                    >
                      {tenantsSummary.tenantRiskCount === null
                        ? 'Unknown'
                        : tenantsSummary.tenantRiskCount === 0
                          ? 'None'
                          : `${tenantsSummary.tenantRiskCount} unknown`}
                    </Badge>
                  </div>
                  <p className='mt-1 text-sm text-muted-foreground'>
                    {tenantsSummary.available
                      ? `Suspended tenants: ${tenantsSummary.suspendedTenants}. Active tenant coverage: ${tenantsSummary.tenantCoverage}%.`
                      : 'Tenant data unavailable — risk cannot be assessed.'}
                  </p>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className='text-base'>Next Actions</CardTitle>
                <p className='text-sm text-muted-foreground'>
                  Work top to bottom — data problems first, then errors, delivery, and tenant risk.
                </p>
              </CardHeader>
              <CardContent className='space-y-3'>
                {anyLoading ? (
                  <>
                    <Skeleton className='h-12 w-full' />
                    <Skeleton className='h-12 w-full' />
                  </>
                ) : nextActions.length === 0 ? (
                  <div className='flex items-start gap-3 rounded-md border border-emerald-500/30 p-3'>
                    <CheckCircle2 className='mt-0.5 h-4 w-4 text-emerald-500' />
                    <div>
                      <div className='text-sm font-medium'>No infra action required</div>
                      <p className='text-sm text-muted-foreground'>
                        All configured dependencies are present and responding in the latest sample.
                      </p>
                    </div>
                  </div>
                ) : (
                  nextActions.map((action, index) => {
                    const Icon = action.icon
                    return (
                      <div
                        key={action.key}
                        className={cn(
                          'flex items-start gap-3 rounded-md border p-3',
                          index === 0 &&
                            (action.severity === 'critical'
                              ? 'border-destructive/50 bg-destructive/5'
                              : 'border-amber-500/40 bg-amber-500/5')
                        )}
                      >
                        <Icon className={cn('mt-0.5 h-4 w-4', action.tone)} />
                        <div className='min-w-0 flex-1'>
                          <div className='flex items-center justify-between gap-2'>
                            <div className='text-sm font-medium'>{action.title}</div>
                            {index === 0 && (
                              <Badge
                                variant={
                                  action.severity === 'critical' ? 'destructive' : 'secondary'
                                }
                              >
                                Do first
                              </Badge>
                            )}
                          </div>
                          <p className='text-sm text-muted-foreground'>{action.detail}</p>
                          <ActionControl
                            actionKey={action.key}
                            onRefresh={handleRefresh}
                            refreshing={isRefreshing}
                          />
                        </div>
                      </div>
                    )
                  })
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        <div
          className='grid grid-cols-1 scroll-mt-20 gap-4 lg:grid-cols-3'
        >
          <Card>
            <CardHeader>
              <CardTitle className='text-base'>Usage Detail</CardTitle>
              <p className='text-sm text-muted-foreground'>
                Content volume and publishing shape from admin system stats.
              </p>
            </CardHeader>
            <CardContent className='space-y-3'>
              {statsLoading ? (
                <>
                  <Skeleton className='h-12 w-full' />
                  <Skeleton className='h-12 w-full' />
                  <Skeleton className='h-12 w-full' />
                </>
              ) : (
                <>
                  <div className='flex items-center justify-between rounded-md border p-3'>
                    <span className='text-sm font-medium'>Collections</span>
                    <span className='text-sm'>{formatCount(content.collectionCount)}</span>
                  </div>
                  <div className='flex items-center justify-between rounded-md border p-3'>
                    <span className='text-sm font-medium'>Entries</span>
                    <span className='text-sm'>{formatCount(content.totalEntries)}</span>
                  </div>
                  <div className='flex items-center justify-between rounded-md border p-3'>
                    <span className='text-sm font-medium'>Published</span>
                    <span className='text-sm'>
                      {content.available
                        ? `${content.publishedEntries} (${content.publishCoverage}%)`
                        : 'Unavailable'}
                    </span>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          <Card id='dashboard-delivery' tabIndex={-1} className='scroll-mt-20'>
            <CardHeader>
              <CardTitle className='text-base'>Delivery Issues</CardTitle>
              <p className='text-sm text-muted-foreground'>
                Webhook last-delivery status across configured destinations.
              </p>
            </CardHeader>
            <CardContent className='space-y-3'>
              {webhooksLoading ? (
                <>
                  <Skeleton className='h-12 w-full' />
                  <Skeleton className='h-12 w-full' />
                  <Skeleton className='h-12 w-full' />
                </>
              ) : (
                <>
                  <div className='flex items-center justify-between rounded-md border p-3'>
                    <span className='text-sm font-medium'>Enabled webhooks</span>
                    <span className='text-sm'>
                      {webhooks.available
                        ? `${webhooks.enabledWebhooks}/${webhooks.webhookCount}`
                        : 'Unavailable'}
                    </span>
                  </div>
                  <div className='flex items-center justify-between rounded-md border p-3'>
                    <span className='text-sm font-medium'>Delivered last run</span>
                    <Badge variant={webhooks.available ? 'outline' : 'secondary'}>
                      {formatCount(webhooks.deliveredWebhooks)}
                    </Badge>
                  </div>
                  <div className='flex items-center justify-between rounded-md border p-3'>
                    <span className='text-sm font-medium'>Failed or pending</span>
                    <Badge
                      variant={
                        webhooks.blockedWebhooks === null
                          ? 'secondary'
                          : webhooks.blockedWebhooks === 0
                            ? 'default'
                            : 'destructive'
                      }
                    >
                      {webhooks.blockedWebhooks === null ? 'Unknown' : webhooks.blockedWebhooks}
                    </Badge>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className='text-base'>Recent Errors</CardTitle>
              <p className='text-sm text-muted-foreground'>
                Current dashboard-visible error sources.
              </p>
            </CardHeader>
            <CardContent className='space-y-3'>
              {anyLoading ? (
                <Skeleton className='h-12 w-full' />
              ) : issueRows.length === 0 ? (
                <div className='flex items-start gap-3 rounded-md border border-emerald-500/30 p-3'>
                  <CheckCircle2 className='mt-0.5 h-4 w-4 text-emerald-500' />
                  <div>
                    <div className='text-sm font-medium'>No current errors</div>
                    <p className='text-sm text-muted-foreground'>
                      Health probes and delivery summaries show no active error state.
                    </p>
                  </div>
                </div>
              ) : (
                issueRows.map((issue) => (
                  <div key={issue.key} className='flex items-start gap-3 rounded-md border p-3'>
                    <AlertTriangle className={cn('mt-0.5 h-4 w-4', issue.tone)} />
                    <div>
                      <div className='text-sm font-medium'>{issue.label}</div>
                      <p className='text-sm text-muted-foreground'>{issue.detail}</p>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>

        <TenantFleetSection
          tenants={tenants}
          topTenants={tenantsSummary.topTenants}
          tenantsLoading={tenantsLoading}
          tenantsError={tenantsError}
          totalTenantUsers={tenantsSummary.totalTenantUsers}
          totalMediaBytes={assets.totalMediaBytes}
          totalMediaAssets={assets.totalMediaAssets}
          assetUsageAvailable={assets.available}
          assetUsageLoading={summaryLoading}
          assetUsageByTenantId={assets.assetUsageByTenantId}
          assetUsageTenantId={assets.scopeTenantId}
          canCreateTenant={canCreateTenant}
          TenantCardSkeleton={TenantCardSkeleton}
        />
      </Main>
    </>
  )
}
