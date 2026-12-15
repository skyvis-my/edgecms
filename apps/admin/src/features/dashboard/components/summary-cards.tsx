import { ActionControl } from './action-control'
import type { ComponentType, ReactNode } from 'react'
import { AlertTriangle, CheckCircle2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import type {
  ContentSummary,
  IssueRow,
  NextActionRow,
  TenantSummary,
  WebhookSummary,
} from '../dashboard-model'

function NoticeItem({
  icon: Icon,
  tone,
  title,
  detail,
  children,
  positive = false,
}: {
  icon: ComponentType<{ className?: string }>
  tone: string
  title: string
  detail: string
  children?: ReactNode
  positive?: boolean
}) {
  return (
    <div
      className={
        positive
          ? 'flex items-start gap-3 rounded-md border border-emerald-500/30 p-3'
          : 'flex items-start gap-3 rounded-md border p-3'
      }
    >
      <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', tone)} />
      <div>
        <div className='text-sm font-semibold text-foreground'>{title}</div>
        <p className='text-sm text-foreground/80'>{detail}</p>
        {children}
      </div>
    </div>
  )
}

function MetricRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className='flex items-center justify-between rounded-md border p-3'>
      <span className='text-sm font-medium'>{label}</span>
      {children}
    </div>
  )
}

function SkeletonRows({ count }: { count: number }) {
  return Array.from({ length: count }, (_, index) => (
    <Skeleton key={index} className='h-12 w-full' />
  ))
}

type OpsPanelProps = {
  label: string
  value: ReactNode
  children: ReactNode
}

function OpsPanel({ label, value, children }: OpsPanelProps) {
  return (
    <div className='rounded-md border p-3'>
      <div className='flex items-center justify-between gap-3'>
        <span className='text-sm font-medium'>{label}</span>
        {value}
      </div>
      <p className='mt-1 text-sm text-foreground/80'>{children}</p>
    </div>
  )
}

type OpsSummaryCardProps = {
  freshnessLabel: string
  healthStale: boolean
  slowestLabel: string
  content: ContentSummary
  openIssueCount: number
  tenants: TenantSummary
  telemetryIncomplete: boolean
}

export function OpsSummaryCard({
  freshnessLabel,
  healthStale,
  slowestLabel,
  content,
  openIssueCount,
  tenants,
  telemetryIncomplete,
}: OpsSummaryCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Ops Summary</CardTitle>
      </CardHeader>
      <CardContent className='space-y-4'>
        <OpsPanel label='Freshness' value={<Badge variant={healthStale ? 'destructive' : 'outline'}>{freshnessLabel}</Badge>}>
          Health refetches every 60s; stale probes reduce trust in green status.
        </OpsPanel>
        <OpsPanel label='Slowest Probe' value={<span className='text-sm'>{slowestLabel}</span>}>
          D1 and KV probes are real operations; R2, assets, scheduler, and queue are binding checks.
        </OpsPanel>
        <OpsPanel
          label='Usage'
          value={
            <Badge variant={content.available ? 'outline' : 'secondary'}>
              {content.available ? `${content.totalEntries} entries` : 'Unavailable'}
            </Badge>
          }
        >
          {content.available
            ? `${content.publishedEntries} published entries across ${content.collectionCount} collections. Publish coverage: ${content.publishCoverage}%.`
            : 'Content telemetry unavailable — usage counts unknown.'}
        </OpsPanel>
        <OpsPanel
          label='Issue Load'
          value={
            <Badge
              variant={
                openIssueCount > 0 ? 'destructive' : telemetryIncomplete ? 'secondary' : 'default'
              }
            >
              {telemetryIncomplete
                ? 'Incomplete'
                : openIssueCount > 0
                  ? `${openIssueCount} open`
                  : 'Clear'}
            </Badge>
          }
        >
          Includes degraded infra, pending workspaces, webhook delivery issues, and telemetry fetch
          errors.
        </OpsPanel>
        <OpsPanel
          label='Pending activation'
          value={
            tenants.available ? (
              <Badge variant={tenants.tenantRiskCount === 0 ? 'default' : 'destructive'}>
                {tenants.tenantRiskCount === 0 ? 'None' : `${tenants.tenantRiskCount} pending`}
              </Badge>
            ) : (
              <Badge variant='secondary'>Unknown</Badge>
            )
          }
        >
          {tenants.available
            ? `Suspended tenants: ${tenants.suspendedTenants}. Active tenant coverage: ${tenants.tenantCoverage}%.`
            : 'Tenant telemetry unavailable — risk unknown.'}
        </OpsPanel>
      </CardContent>
    </Card>
  )
}

type NextActionsCardProps = {
  loading: boolean
  openIssueCount: number
  telemetryIncomplete: boolean
  onRefresh: () => void
  refreshing: boolean
  actions: NextActionRow[]
}

export function NextActionsCard({
  loading,
  openIssueCount,
  telemetryIncomplete,
  actions,
  onRefresh,
  refreshing,
}: NextActionsCardProps) {
  const hasActions = !loading && (openIssueCount > 0 || telemetryIncomplete)
  return (
    <Card className={hasActions ? 'border-destructive/60 shadow-sm' : undefined}>
      <CardHeader className='flex flex-row items-center justify-between gap-2'>
        <CardTitle className='text-base'>Next Actions</CardTitle>
        {hasActions && actions.length > 0 && (
          <Badge variant='destructive'>{actions.length} to address</Badge>
        )}
      </CardHeader>
      <CardContent className='space-y-3'>
        {loading ? (
          <SkeletonRows count={2} />
        ) : openIssueCount === 0 && !telemetryIncomplete ? (
          <NoticeItem
            positive
            icon={CheckCircle2}
            tone='text-emerald-700 dark:text-emerald-400'
            title='No infra action required'
            detail='All configured dependencies are present and responding in the latest sample.'
          />
        ) : actions.length > 0 ? (
          actions.map((action) => (
            <NoticeItem
              key={action.key}
              icon={action.icon}
              tone={action.tone}
              title={action.title}
              detail={action.detail}
            >
              <ActionControl actionKey={action.key} onRefresh={onRefresh} refreshing={refreshing} />
            </NoticeItem>
          ))
        ) : (
          <NoticeItem
            icon={AlertTriangle}
            tone='text-amber-700 dark:text-amber-400'
            title='Telemetry incomplete'
            detail='Some dashboard sources are unavailable. Refresh to retry before trusting green status.'
          />
        )}
      </CardContent>
    </Card>
  )
}

type UsageDetailCardProps = {
  loading: boolean
  content: ContentSummary
}

export function UsageDetailCard({ loading, content }: UsageDetailCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Usage Detail</CardTitle>
        <p className='text-sm text-foreground/80'>
          Content volume and publishing shape from admin system stats.
        </p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {loading ? (
          <SkeletonRows count={3} />
        ) : content.available ? (
          <>
            <MetricRow label='Collections'>
              <span className='text-sm font-medium'>{content.collectionCount}</span>
            </MetricRow>
            <MetricRow label='Entries'>
              <span className='text-sm font-medium'>{content.totalEntries}</span>
            </MetricRow>
            <MetricRow label='Published'>
              <span className='text-sm font-medium'>
                {content.publishedEntries} ({content.publishCoverage}%)
              </span>
            </MetricRow>
          </>
        ) : (
          <>
            <MetricRow label='Collections'>
              <span className='text-sm font-medium'>Unavailable</span>
            </MetricRow>
            <MetricRow label='Entries'>
              <span className='text-sm font-medium'>Unavailable</span>
            </MetricRow>
            <MetricRow label='Published'>
              <span className='text-sm font-medium'>Unavailable</span>
            </MetricRow>
          </>
        )}
      </CardContent>
    </Card>
  )
}

type DeliveryIssuesCardProps = {
  loading: boolean
  webhooks: WebhookSummary
}

export function DeliveryIssuesCard({ loading, webhooks }: DeliveryIssuesCardProps) {
  return (
    <Card id='dashboard-delivery' tabIndex={-1} className='scroll-mt-20'>
      <CardHeader>
        <CardTitle className='text-base'>Delivery Issues</CardTitle>
        <p className='text-sm text-foreground/80'>
          Webhook last-delivery status across configured destinations.
        </p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {loading ? (
          <SkeletonRows count={3} />
        ) : webhooks.available ? (
          <>
            <MetricRow label='Enabled webhooks'>
              <span className='text-sm font-medium'>
                {webhooks.enabledWebhooks}/{webhooks.webhookCount}
              </span>
            </MetricRow>
            <MetricRow label='Delivered last run'>
              <Badge variant='outline'>{webhooks.deliveredWebhooks}</Badge>
            </MetricRow>
            <MetricRow label='Failed or pending'>
              <Badge variant={webhooks.blockedWebhooks === 0 ? 'default' : 'destructive'}>
                {webhooks.blockedWebhooks}
              </Badge>
            </MetricRow>
          </>
        ) : (
          <>
            <MetricRow label='Enabled webhooks'>
              <span className='text-sm font-medium'>Unavailable</span>
            </MetricRow>
            <MetricRow label='Delivered last run'>
              <Badge variant='secondary'>Unknown</Badge>
            </MetricRow>
            <MetricRow label='Failed or pending'>
              <Badge variant='secondary'>Unknown</Badge>
            </MetricRow>
          </>
        )}
      </CardContent>
    </Card>
  )
}

export function RecentErrorsCard({ issueRows }: { issueRows: IssueRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Recent Errors</CardTitle>
        <p className='text-sm text-foreground/80'>Current dashboard-visible error sources.</p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {issueRows.length === 0 ? (
          <NoticeItem
            positive
            icon={CheckCircle2}
            tone='text-emerald-700 dark:text-emerald-400'
            title='No current errors'
            detail='Health probes and delivery summaries show no active error state.'
          />
        ) : (
          issueRows.map((issue) => (
            <NoticeItem
              key={issue.key}
              icon={AlertTriangle}
              tone={issue.tone}
              title={issue.label}
              detail={issue.detail}
            />
          ))
        )}
      </CardContent>
    </Card>
  )
}
