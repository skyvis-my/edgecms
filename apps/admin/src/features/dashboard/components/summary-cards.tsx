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
  positive = false,
}: {
  icon: ComponentType<{ className?: string }>
  tone: string
  title: string
  detail: string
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
      <Icon className={cn('mt-0.5 h-4 w-4', tone)} />
      <div>
        <div className='text-sm font-medium'>{title}</div>
        <p className='text-xs text-muted-foreground'>{detail}</p>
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
      <p className='mt-1 text-xs text-muted-foreground'>{children}</p>
    </div>
  )
}

type OpsSummaryCardProps = {
  freshnessLabel: string
  slowestLabel: string
  content: ContentSummary
  openIssueCount: number
  tenants: TenantSummary
}

export function OpsSummaryCard({
  freshnessLabel,
  slowestLabel,
  content,
  openIssueCount,
  tenants,
}: OpsSummaryCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Ops Summary</CardTitle>
      </CardHeader>
      <CardContent className='space-y-4'>
        <OpsPanel label='Freshness' value={<Badge variant='outline'>{freshnessLabel}</Badge>}>
          Health refetches every 60s; stale probes reduce trust in green status.
        </OpsPanel>
        <OpsPanel label='Slowest Probe' value={<span className='text-sm'>{slowestLabel}</span>}>
          D1 and KV probes are real operations; R2, assets, scheduler, and queue are binding
          checks.
        </OpsPanel>
        <OpsPanel
          label='Usage'
          value={<Badge variant='outline'>{content.totalEntries} entries</Badge>}
        >
          {content.publishedEntries} published entries across {content.collectionCount}{' '}
          collections. Publish coverage: {content.publishCoverage}%.
        </OpsPanel>
        <OpsPanel
          label='Issue Load'
          value={
            <Badge variant={openIssueCount === 0 ? 'default' : 'destructive'}>
              {openIssueCount === 0 ? 'Clear' : `${openIssueCount} open`}
            </Badge>
          }
        >
          Includes degraded infra, non-active tenants, webhook delivery issues, and telemetry
          fetch errors.
        </OpsPanel>
        <OpsPanel
          label='Tenant Risk'
          value={
            <Badge variant={tenants.tenantRiskCount === 0 ? 'default' : 'destructive'}>
              {tenants.tenantRiskCount === 0 ? 'None' : `${tenants.tenantRiskCount} non-active`}
            </Badge>
          }
        >
          Suspended tenants: {tenants.suspendedTenants}. Active tenant coverage:{' '}
          {tenants.tenantCoverage}%.
        </OpsPanel>
      </CardContent>
    </Card>
  )
}

type NextActionsCardProps = {
  loading: boolean
  openIssueCount: number
  actions: NextActionRow[]
}

export function NextActionsCard({ loading, openIssueCount, actions }: NextActionsCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Next Actions</CardTitle>
      </CardHeader>
      <CardContent className='space-y-3'>
        {loading ? (
          <SkeletonRows count={2} />
        ) : openIssueCount === 0 ? (
          <NoticeItem
            positive
            icon={CheckCircle2}
            tone='text-emerald-500'
            title='No infra action required'
            detail='All configured dependencies are present and responding in the latest sample.'
          />
        ) : (
          actions.map((action) => (
            <NoticeItem
              key={action.key}
              icon={action.icon}
              tone={action.tone}
              title={action.title}
              detail={action.detail}
            />
          ))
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
        <p className='text-sm text-muted-foreground'>
          Content volume and publishing shape from admin system stats.
        </p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {loading ? (
          <SkeletonRows count={3} />
        ) : (
          <>
            <MetricRow label='Collections'>
              <span className='text-sm'>{content.collectionCount}</span>
            </MetricRow>
            <MetricRow label='Entries'>
              <span className='text-sm'>{content.totalEntries}</span>
            </MetricRow>
            <MetricRow label='Published'>
              <span className='text-sm'>
                {content.publishedEntries} ({content.publishCoverage}%)
              </span>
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
    <Card>
      <CardHeader>
        <CardTitle className='text-base'>Delivery Issues</CardTitle>
        <p className='text-sm text-muted-foreground'>
          Webhook last-delivery status across configured destinations.
        </p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {loading ? (
          <SkeletonRows count={3} />
        ) : (
          <>
            <MetricRow label='Enabled webhooks'>
              <span className='text-sm'>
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
        <p className='text-sm text-muted-foreground'>Current dashboard-visible error sources.</p>
      </CardHeader>
      <CardContent className='space-y-3'>
        {issueRows.length === 0 ? (
          <NoticeItem
            positive
            icon={CheckCircle2}
            tone='text-emerald-500'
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
