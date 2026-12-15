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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  getHealthStatusLabel,
  scoreToBarClass,
  scoreToReadiness,
  type ContentSummary,
  type HealthStatus,
  type ServiceSummary,
  type TenantSummary,
  type WebhookSummary,
} from '../dashboard-model'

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

export function TenantCardSkeleton() {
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

type DashboardHeaderProps = {
  freshnessLabel: string
  healthStale: boolean
  version: string | undefined
  onRefresh: () => void
  isRefreshing: boolean
}

export function DashboardHeader({
  freshnessLabel,
  healthStale,
  version,
  onRefresh,
  isRefreshing,
}: DashboardHeaderProps) {
  return (
    <div className='flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between'>
      <div>
        <h1 className='text-2xl font-bold tracking-tight'>Infrastructure Command Center</h1>
        <p className='text-sm text-foreground/80'>
          Health, bindings, tenant fleet, and delivery readiness for this EdgeCMS instance.
        </p>
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <Badge variant={healthStale ? 'destructive' : 'outline'} className='gap-1 text-sm'>
          <RefreshCw className='h-3.5 w-3.5' />
          Health {freshnessLabel}
        </Badge>
        {version && <Badge variant='secondary'>API {version}</Badge>}
        <Button
          type='button'
          variant='outline'
          size='sm'
          aria-label='Refresh dashboard'
          onClick={isRefreshing ? undefined : onRefresh}
          id='dashboard-refresh'
          aria-busy={isRefreshing}
          aria-disabled={isRefreshing}
        >
          <RefreshCw className={cn('h-4 w-4', isRefreshing && 'motion-safe:animate-spin')} />
          {isRefreshing ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
    </div>
  )
}

type DashboardErrorBannersProps = {
  healthError: unknown
  summaryError: unknown
}

export function DashboardErrorBanners({ healthError, summaryError }: DashboardErrorBannersProps) {
  return (
    <div role='alert' className='grid gap-2 empty:hidden'>
      {Boolean(healthError) && (
        <ErrorBanner message='Failed to fetch system health. The API may be unavailable.' />
      )}
      {Boolean(summaryError) && (
        <ErrorBanner message='Could not refresh content, webhook and media totals.' />
      )}
    </div>
  )
}

type ReadinessScoreCardProps = {
  loading: boolean
  services: ServiceSummary
  serviceCount: number
}

export function ReadinessScoreCard({ loading, services, serviceCount }: ReadinessScoreCardProps) {
  if (loading) return <StatsCardSkeleton />

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>Readiness Score</CardTitle>
        <ShieldCheck className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        {services.readinessScore !== null ? (
          <>
            <div className='flex items-end gap-2'>
              <div className='text-3xl font-bold'>{services.readinessScore}</div>
              <span className='pb-1 text-sm text-foreground/80'>/ 100</span>
            </div>
            <p className='mt-1 text-sm text-foreground/80'>
              {scoreToReadiness(services.readinessScore)} based on {serviceCount} edge bindings
            </p>
            <div
              role='meter'
              aria-label='Readiness score'
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={services.readinessScore ?? undefined}
              className='mt-3 h-2 rounded-full bg-muted'
            >
              <div
                className={cn('h-2 rounded-full', scoreToBarClass(services.readinessScore))}
                style={{ width: `${services.readinessScore ?? 0}%` }}
              />
            </div>
          </>
        ) : (
          <>
            <div className='text-3xl font-bold'>—</div>
            <p className='mt-1 text-sm font-medium text-amber-700 dark:text-amber-400'>
              {scoreToReadiness(services.readinessScore)}
            </p>
            <div className='mt-3 h-2 rounded-full bg-muted' aria-hidden='true' />
          </>
        )}
      </CardContent>
    </Card>
  )
}

type SystemPulseCardProps = {
  loading: boolean
  status: HealthStatus['status'] | undefined
  services: ServiceSummary
}

export function SystemPulseCard({ loading, status, services }: SystemPulseCardProps) {
  if (loading) return <StatsCardSkeleton />

  const pulseStatus = services.available ? status : undefined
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
  return (
    <Card className={pulseSurface}>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>System Pulse</CardTitle>
        <Activity aria-hidden className={cn('size-4', pulseTone)} />
      </CardHeader>
      <CardContent>
        <div className={cn('text-2xl font-bold', pulseTone)}>
          {getHealthStatusLabel(pulseStatus)}
        </div>
        <p className='text-sm text-foreground/80'>
          {services.available
            ? `${services.healthyServices} healthy, ${services.degradedServices.length} ${services.degradedServices.length === 1 ? 'needs' : 'need'} attention`
            : 'Health telemetry unavailable'}
        </p>
      </CardContent>
    </Card>
  )
}

type DependencyCoverageCardProps = {
  loading: boolean
  available: boolean
  healthyServices: number
  serviceCount: number
}

export function DependencyCoverageCard({
  loading,
  available,
  healthyServices,
  serviceCount,
}: DependencyCoverageCardProps) {
  if (loading) return <StatsCardSkeleton />

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>Dependency Coverage</CardTitle>
        <CheckCircle2 className='h-4 w-4 text-foreground/70' />
      </CardHeader>
      <CardContent>
        <div className='text-2xl font-bold'>
          {available ? `${healthyServices}/${serviceCount}` : `—/${serviceCount}`}
        </div>
        <p className='text-sm text-foreground/80'>
          {available ? 'Required Cloudflare bindings responding' : 'Health telemetry unavailable'}
        </p>
      </CardContent>
    </Card>
  )
}

type ContentUsageCardProps = {
  loading: boolean
  content: ContentSummary
}

export function ContentUsageCard({ loading, content }: ContentUsageCardProps) {
  if (loading) return <StatsCardSkeleton />

  return (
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
              <span className='pb-0.5 text-sm text-foreground/80'>entries</span>
            </div>
            <p className='text-sm text-foreground/80'>
              {content.collectionCount} collections, {content.publishCoverage}% published
            </p>
          </>
        ) : (
          <>
            <div className='text-2xl font-bold'>—</div>
            <p className='text-sm font-medium text-amber-700 dark:text-amber-400'>
              Content telemetry unavailable
            </p>
          </>
        )}
      </CardContent>
    </Card>
  )
}

type IssuesCardProps = {
  loading: boolean
  openIssueCount: number
  webhooks: WebhookSummary
  degradedServicesCount: number
  infraAvailable: boolean
  telemetryIncomplete: boolean
}

export function IssuesCard({
  loading,
  openIssueCount,
  webhooks,
  degradedServicesCount,
  infraAvailable,
  telemetryIncomplete,
}: IssuesCardProps) {
  if (loading) return <StatsCardSkeleton />

  const webhookSummary = webhooks.available
    ? `${webhooks.failedWebhooks} failed ${webhooks.failedWebhooks === 1 ? 'webhook' : 'webhooks'}, ${webhooks.pendingWebhooks} pending`
    : 'Webhook telemetry unavailable'
  const infraSummary = infraAvailable
    ? `${degradedServicesCount} infra flagged`
    : 'infra telemetry unavailable'

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>Issues & Errors</CardTitle>
        <AlertTriangle className='h-4 w-4 text-foreground/70' />
      </CardHeader>
      <CardContent>
        <div className='flex items-center gap-2'>
          <div className='text-2xl font-bold'>{telemetryIncomplete ? '—' : openIssueCount}</div>
          <Badge
            variant={
              openIssueCount > 0 ? 'destructive' : telemetryIncomplete ? 'secondary' : 'default'
            }
          >
            {openIssueCount > 0 ? 'Review' : telemetryIncomplete ? 'Incomplete' : 'Clear'}
          </Badge>
        </div>
        <p className='text-sm text-foreground/80'>{`${webhookSummary}, ${infraSummary}`}</p>
      </CardContent>
    </Card>
  )
}

type TenantFleetCardProps = {
  loading: boolean
  tenants: TenantSummary
}

export function TenantFleetCard({ loading, tenants }: TenantFleetCardProps) {
  if (loading) return <StatsCardSkeleton />

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>Tenant Fleet</CardTitle>
        <Users className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        {tenants.available ? (
          <>
            <div className='flex items-end gap-2'>
              <div className='text-2xl font-bold'>{tenants.activeTenants}</div>
              <span className='pb-0.5 text-sm text-foreground/80'>active</span>
            </div>
            <p className='text-sm text-foreground/80'>
              {tenants.tenantCoverage}% active across {tenants.totalTenants} tenants,{' '}
              {tenants.totalTenantUsers === null ? 'user total unavailable' : `${tenants.totalTenantUsers} users`}
            </p>
          </>
        ) : (
          <>
            <div className='text-2xl font-bold'>—</div>
            <p className='text-sm font-medium text-amber-700 dark:text-amber-400'>
              Tenant telemetry unavailable
            </p>
          </>
        )}
      </CardContent>
    </Card>
  )
}
