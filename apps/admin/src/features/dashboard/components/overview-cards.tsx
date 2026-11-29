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
  version: string | undefined
}

export function DashboardHeader({ freshnessLabel, version }: DashboardHeaderProps) {
  return (
    <div className='flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between'>
      <div>
        <h2 className='text-2xl font-bold tracking-tight'>Infrastructure Command Center</h2>
        <p className='text-muted-foreground'>
          Health, bindings, tenant fleet, and delivery readiness for this EdgeCMS instance.
        </p>
      </div>
      <div className='flex flex-wrap gap-2'>
        <Badge variant='outline' className='gap-1'>
          <RefreshCw className='h-3.5 w-3.5' />
          Health {freshnessLabel}
        </Badge>
        {version && <Badge variant='secondary'>API {version}</Badge>}
      </div>
    </div>
  )
}

type DashboardErrorBannersProps = {
  healthError: unknown
  summaryError: unknown
}

export function DashboardErrorBanners({
  healthError,
  summaryError,
}: DashboardErrorBannersProps) {
  return (
    <>
      {healthError && (
        <ErrorBanner message='Failed to fetch system health. The API may be unavailable.' />
      )}
      {summaryError && (
        <ErrorBanner message='Failed to fetch content usage stats. Usage telemetry may be stale.' />
      )}
      {summaryError && (
        <ErrorBanner message='Failed to fetch webhook status. Delivery issue count may be incomplete.' />
      )}
      {summaryError && (
        <ErrorBanner message='Failed to fetch media usage. Tenant storage totals may be stale.' />
      )}
    </>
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
        <div className='flex items-end gap-2'>
          <div className='text-3xl font-bold'>{services.readinessScore}</div>
          <span className='pb-1 text-sm text-muted-foreground'>/ 100</span>
        </div>
        <p className='mt-1 text-xs text-muted-foreground'>
          {scoreToReadiness(services.readinessScore)} based on {serviceCount} edge bindings
        </p>
        <div className='mt-3 h-2 rounded-full bg-muted'>
          <div
            className={cn('h-2 rounded-full', scoreToBarClass(services.readinessScore))}
            style={{ width: `${services.readinessScore}%` }}
          />
        </div>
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

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>System Pulse</CardTitle>
        <Activity className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        <div className='flex items-center gap-2'>
          <div className='text-2xl font-bold'>{getHealthStatusLabel(status)}</div>
          {status && <Badge variant={status === 'ok' ? 'default' : 'destructive'}>{status}</Badge>}
        </div>
        <p className='text-xs text-muted-foreground'>
          {services.healthyServices} healthy, {services.degradedServices.length} need attention
        </p>
      </CardContent>
    </Card>
  )
}

type DependencyCoverageCardProps = {
  loading: boolean
  healthyServices: number
  serviceCount: number
}

export function DependencyCoverageCard({
  loading,
  healthyServices,
  serviceCount,
}: DependencyCoverageCardProps) {
  if (loading) return <StatsCardSkeleton />

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>Dependency Coverage</CardTitle>
        <CheckCircle2 className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        <div className='text-2xl font-bold'>
          {healthyServices}/{serviceCount}
        </div>
        <p className='text-xs text-muted-foreground'>
          Required Cloudflare bindings responding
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
        <div className='flex items-end gap-2'>
          <div className='text-2xl font-bold'>{content.totalEntries}</div>
          <span className='pb-0.5 text-sm text-muted-foreground'>entries</span>
        </div>
        <p className='text-xs text-muted-foreground'>
          {content.collectionCount} collections, {content.publishCoverage}% published
        </p>
      </CardContent>
    </Card>
  )
}

type IssuesCardProps = {
  loading: boolean
  openIssueCount: number
  webhooks: WebhookSummary
  degradedServicesCount: number
}

export function IssuesCard({
  loading,
  openIssueCount,
  webhooks,
  degradedServicesCount,
}: IssuesCardProps) {
  if (loading) return <StatsCardSkeleton />

  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <CardTitle className='text-sm font-medium'>Issues & Errors</CardTitle>
        <AlertTriangle className='h-4 w-4 text-muted-foreground' />
      </CardHeader>
      <CardContent>
        <div className='flex items-center gap-2'>
          <div className='text-2xl font-bold'>{openIssueCount}</div>
          <Badge variant={openIssueCount === 0 ? 'default' : 'destructive'}>
            {openIssueCount === 0 ? 'Clear' : 'Review'}
          </Badge>
        </div>
        <p className='text-xs text-muted-foreground'>
          {webhooks.failedWebhooks} failed webhook, {webhooks.pendingWebhooks} pending,{' '}
          {degradedServicesCount} infra flagged
        </p>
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
        <div className='flex items-end gap-2'>
          <div className='text-2xl font-bold'>{tenants.activeTenants}</div>
          <span className='pb-0.5 text-sm text-muted-foreground'>active</span>
        </div>
        <p className='text-xs text-muted-foreground'>
          {tenants.tenantCoverage}% active across {tenants.totalTenants} tenants,{' '}
          {tenants.totalTenantUsers} users
        </p>
      </CardContent>
    </Card>
  )
}
