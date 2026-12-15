import type { ComponentType } from 'react'
import {
  AlertTriangle,
  Clock,
  Database,
  HardDrive,
  Radio,
  RefreshCw,
  Server,
  Users,
  Zap,
} from 'lucide-react'
import type { Tenant } from '@/features/tenants/api'

export type HealthSubsystemStatus = 'ok' | 'missing' | 'error'
export type HealthSubsystem =
  | HealthSubsystemStatus
  | {
      status?: HealthSubsystemStatus
      latencyMs?: number
    }

export type HealthStatus = {
  status: 'ok' | 'degraded' | 'unhealthy'
  timestamp: string
  version?: string
  subsystems: {
    database: HealthSubsystem
    cache: HealthSubsystem
    media: HealthSubsystem
    assets: HealthSubsystem
    scheduler: HealthSubsystem
    webhooks: HealthSubsystem
  }
}

export type SystemStats = {
  collections: number
  entries: number
  publishedEntries: number
}

export type AssetUsageSummary = {
  tenantId: string
  assetCount: number
  totalBytes: number
}

export type WebhookStatusSummary = {
  total: number
  enabled: number
  failed: number
  pending: number
  delivered: number
}

export type DashboardSummary = {
  stats: SystemStats
  webhooks: WebhookStatusSummary
  assets: AssetUsageSummary
}

// Treat a partial or malformed response as one failed source, never as zero usage.
export function validateDashboardSummary(summary: DashboardSummary): DashboardSummary {
  const { stats, webhooks, assets } = summary ?? {}
  const counts = [
    stats?.collections, stats?.entries, stats?.publishedEntries,
    webhooks?.total, webhooks?.enabled, webhooks?.failed, webhooks?.pending, webhooks?.delivered,
    assets?.assetCount, assets?.totalBytes,
  ]
  if (
    typeof assets?.tenantId !== 'string' ||
    !assets.tenantId.trim() ||
    !counts.every((value) => Number.isSafeInteger(value) && value >= 0)
  ) {
    throw new Error('Incomplete dashboard summary')
  }
  return summary
}

export type ServiceRow = {
  key: string
  name: string
  owner: string
  binding: string
  icon: ComponentType<{ className?: string }>
  subsystem: HealthSubsystem | undefined
  detail: string
  status: string
  latencyLabel: string | null
  latencyMs: number | null
}

export type IssueRow = {
  key: string
  label: string
  detail: string
  tone: string
}

export type NextActionRow = {
  key: string
  icon: ComponentType<{ className?: string }>
  tone: string
  title: string
  detail: string
}

export type ServiceSummary = ReturnType<typeof summarizeServices>
export type TenantSummary = ReturnType<typeof summarizeTenants>
export type ContentSummary = ReturnType<typeof summarizeContent>
export type WebhookSummary = ReturnType<typeof summarizeWebhooks>

type ServiceDefinition = {
  key: string
  name: string
  owner: string
  binding: string
  icon: ComponentType<{ className?: string }>
  detail: string
  subsystemOf: (subsystems: HealthStatus['subsystems']) => HealthSubsystem
}

const SERVICE_DEFINITIONS: ServiceDefinition[] = [
  {
    key: 'database',
    name: 'D1 database',
    owner: 'Persistence',
    binding: 'DB',
    icon: Database,
    detail: 'Tenant metadata and CMS records',
    subsystemOf: (subsystems) => subsystems.database,
  },
  {
    key: 'cache',
    name: 'KV cache',
    owner: 'Edge cache',
    binding: 'CACHE',
    icon: Zap,
    detail: 'Low-latency cached reads',
    subsystemOf: (subsystems) => subsystems.cache,
  },
  {
    key: 'media',
    name: 'Media bucket',
    owner: 'Asset storage',
    binding: 'MEDIA',
    icon: HardDrive,
    detail: 'Original uploaded media',
    subsystemOf: (subsystems) => subsystems.media,
  },
  {
    key: 'assets',
    name: 'Static assets',
    owner: 'Admin delivery',
    binding: 'ASSETS',
    icon: Server,
    detail: 'Built admin SPA assets',
    subsystemOf: (subsystems) => subsystems.assets,
  },
  {
    key: 'scheduler',
    name: 'Publish scheduler',
    owner: 'Automation',
    binding: 'PUBLISH_SCHEDULER',
    icon: Clock,
    detail: 'Durable Object scheduled publishing',
    subsystemOf: (subsystems) => subsystems.scheduler,
  },
  {
    key: 'webhooks',
    name: 'Webhook queue',
    owner: 'Delivery',
    binding: 'WEBHOOK_QUEUE',
    icon: Radio,
    detail: 'Async webhook fan-out',
    subsystemOf: (subsystems) => subsystems.webhooks,
  },
]

function getSubsystemStatus(subsystem: HealthSubsystem | undefined) {
  if (!subsystem) return 'unknown'
  if (typeof subsystem === 'string') return subsystem
  return subsystem.status ?? 'unknown'
}

function getSubsystemLatencyLabel(subsystem: HealthSubsystem | undefined) {
  if (!subsystem || typeof subsystem === 'string' || typeof subsystem.latencyMs !== 'number') {
    return null
  }
  return `${subsystem.latencyMs}ms`
}

function getSubsystemLatencyMs(subsystem: HealthSubsystem | undefined) {
  if (!subsystem || typeof subsystem === 'string' || typeof subsystem.latencyMs !== 'number') {
    return null
  }
  return subsystem.latencyMs
}

export function getHealthStatusLabel(status: HealthStatus['status'] | undefined) {
  if (status === 'ok') return 'Stable'
  if (status === 'degraded') return 'Degraded'
  if (status === 'unhealthy') return 'Unhealthy'
  return 'Unknown'
}

export function getStatusBadgeVariant(status: string) {
  if (status === 'ok') return 'default'
  if (status === 'missing' || status === 'unknown') return 'secondary'
  return 'destructive'
}

export function getStatusTone(status: string) {
  if (status === 'ok') return 'text-emerald-700 dark:text-emerald-400'
  if (status === 'missing' || status === 'unknown') return 'text-amber-700 dark:text-amber-400'
  if (status === 'error') return 'text-destructive'
  return 'text-amber-700 dark:text-amber-400'
}

export function formatRelativeTime(timestamp: string | undefined) {
  if (!timestamp) return 'No health sample yet'

  const sampledAt = new Date(timestamp).getTime()
  if (Number.isNaN(sampledAt)) return 'Invalid health timestamp'

  const diffSeconds = Math.max(0, Math.round((Date.now() - sampledAt) / 1000))
  if (diffSeconds < 60) return `${diffSeconds}s ago`

  const diffMinutes = Math.round(diffSeconds / 60)
  if (diffMinutes < 60) return `${diffMinutes}m ago`

  const diffHours = Math.round(diffMinutes / 60)
  return `${diffHours}h ago`
}

function statusToScore(status: string): number | null {
  if (status === 'ok') return 100
  if (status === 'missing') return 50
  if (status === 'error') return 0
  return null
}

export function scoreToReadiness(score: number | null) {
  if (score === null) return 'Insufficient telemetry — readiness unknown'
  if (score === 100) return 'Production ready'
  if (score >= 70) return 'Watch closely'
  return 'Action required'
}

export function scoreToBarClass(score: number | null) {
  if (score === null) return 'bg-muted'
  if (score === 100) return 'bg-emerald-600 dark:bg-emerald-500'
  if (score >= 70) return 'bg-amber-600 dark:bg-amber-500'
  return 'bg-destructive'
}

export function getServiceAction(status: string) {
  if (status === 'ok') return 'No action'
  if (status === 'missing') return 'Bind resource'
  if (status === 'error') return 'Inspect worker logs'
  return 'Refresh health'
}

export function buildServiceRows(health: HealthStatus | undefined): ServiceRow[] {
  const subsystems = health?.subsystems

  return SERVICE_DEFINITIONS.map(({ subsystemOf, ...service }) => {
    const subsystem = subsystems ? subsystemOf(subsystems) : undefined
    return {
      ...service,
      subsystem,
      status: getSubsystemStatus(subsystem),
      latencyLabel: getSubsystemLatencyLabel(subsystem),
      latencyMs: getSubsystemLatencyMs(subsystem),
    }
  })
}

export function summarizeServices(serviceRows: ServiceRow[], stale = false) {
  const healthyServices = serviceRows.filter((service) => service.status === 'ok').length
  const degradedServices = serviceRows.filter(
    (service) => service.status === 'error' || service.status === 'missing'
  )
  const knownScores = serviceRows
    .map((service) => statusToScore(service.status))
    .filter((score): score is number => score !== null)
  const readinessScore =
    knownScores.length === serviceRows.length && knownScores.length > 0
      ? Math.round(knownScores.reduce((total, score) => total + score, 0) / knownScores.length)
      : null
  const slowestService = serviceRows
    .filter((service) => typeof service.latencyMs === 'number')
    .sort((a, b) => (b.latencyMs ?? 0) - (a.latencyMs ?? 0))[0]

  return {
    available: !stale && knownScores.length === serviceRows.length && knownScores.length > 0,
    healthyServices,
    degradedServices,
    readinessScore:
      stale || readinessScore === null
        ? null
        : degradedServices.some((service) => service.status === 'error')
          ? Math.min(49, readinessScore)
          : degradedServices.length
            ? Math.min(69, readinessScore)
            : readinessScore,
    slowestService,
  }
}

export function formatSlowestServiceLabel(service: ServiceRow | undefined) {
  return service ? `${service.name} ${service.latencyLabel}` : 'No latency samples'
}

export function summarizeTenants(tenants: Tenant[] | undefined) {
  const totalTenants = tenants?.length ?? 0
  const activeTenants = tenants?.filter((tenant) => tenant.status === 'active').length ?? 0
  const suspendedTenants = tenants?.filter((tenant) => tenant.status === 'suspended').length ?? 0
  const totalTenantUsers = tenants?.every((tenant) => typeof tenant.userCount === 'number')
    ? tenants.reduce((total, tenant) => total + (tenant.userCount ?? 0), 0)
    : null
  const topTenants = tenants
    ?.slice()
    .sort((a, b) => (b.userCount ?? 0) - (a.userCount ?? 0))
    .slice(0, 6)

  return {
    available: tenants !== undefined,
    totalTenants,
    activeTenants,
    suspendedTenants,
    totalTenantUsers,
    tenantCoverage: totalTenants > 0 ? Math.round((activeTenants / totalTenants) * 100) : 0,
    tenantRiskCount: tenants?.filter((tenant) => tenant.status === 'pending').length ?? 0,
    topTenants,
  }
}

export function summarizeContent(stats: SystemStats | undefined) {
  const publishedEntries = stats?.publishedEntries ?? 0
  const totalEntries = stats?.entries ?? 0

  return {
    available: stats !== undefined,
    publishedEntries,
    totalEntries,
    collectionCount: stats?.collections ?? 0,
    publishCoverage: totalEntries > 0 ? Math.round((publishedEntries / totalEntries) * 100) : 0,
  }
}

export function summarizeWebhooks(webhooks: WebhookStatusSummary | undefined) {
  const failedWebhooks = webhooks?.failed ?? 0
  const pendingWebhooks = webhooks?.pending ?? 0

  return {
    available: webhooks !== undefined,
    webhookCount: webhooks?.total ?? 0,
    enabledWebhooks: webhooks?.enabled ?? 0,
    failedWebhooks,
    pendingWebhooks,
    deliveredWebhooks: webhooks?.delivered ?? 0,
    blockedWebhooks: failedWebhooks + pendingWebhooks,
  }
}

export function summarizeAssetUsage(assets: AssetUsageSummary | undefined) {
  const assetUsage = assets ? [assets] : undefined

  return {
    available: assets !== undefined,
    assetUsageByTenantId: new Map((assetUsage ?? []).map((usage) => [usage.tenantId, usage])),
    // The summary endpoint is single-tenant shaped (`tenantId || 'global'`
    // server-side): totals below describe ONLY this scope, never the fleet.
    scopeTenantId: assets?.tenantId ?? null,
    totalMediaBytes: assetUsage?.reduce((total, usage) => total + usage.totalBytes, 0) ?? 0,
    totalMediaAssets: assetUsage?.reduce((total, usage) => total + usage.assetCount, 0) ?? 0,
  }
}

export function buildIssueRows(input: {
  degradedServices: ServiceRow[]
  failedWebhooks: number
  staleTelemetryIssues: number
}) {
  const issueRows: IssueRow[] = input.degradedServices.map((service) => ({
    key: service.key,
    label: service.name,
    detail: `${service.binding} reports ${service.status}`,
    tone: getStatusTone(service.status),
  }))

  if (input.failedWebhooks > 0) {
    issueRows.push({
      key: 'webhook-failures',
      label: 'Webhook failures',
      detail: `Latest delivery failed for ${input.failedWebhooks} ${input.failedWebhooks === 1 ? 'destination' : 'destinations'}`,
      tone: 'text-destructive',
    })
  }

  if (input.staleTelemetryIssues > 0) {
    issueRows.push({
      key: 'telemetry-errors',
      label: 'Telemetry fetch errors',
      detail: `${input.staleTelemetryIssues} dashboard ${input.staleTelemetryIssues === 1 ? 'source' : 'sources'} unavailable`,
      tone: 'text-amber-700 dark:text-amber-400',
    })
  }

  return issueRows
}

export function buildNextActions(input: {
  degradedServices: ServiceRow[]
  failedWebhooks: number
  pendingWebhooks: number
  tenantRiskCount: number
  staleTelemetryIssues: number
}) {
  const actions: NextActionRow[] = input.degradedServices.map((service) => ({
    key: service.key,
    icon: AlertTriangle,
    tone: getStatusTone(service.status),
    title: `${service.name}: ${getServiceAction(service.status)}`,
    detail: `${service.binding} reports ${service.status}. ${service.detail}.`,
  }))

  if (input.failedWebhooks > 0) {
    actions.push({
      key: 'webhook-failures',
      icon: AlertTriangle,
      tone: 'text-destructive',
      title: 'Webhook delivery failures',
      detail: `Review the latest failure at ${input.failedWebhooks} webhook ${input.failedWebhooks === 1 ? 'destination' : 'destinations'}.`,
    })
  }

  if (input.pendingWebhooks > 0) {
    actions.push({
      key: 'webhook-pending',
      icon: Clock,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Webhook deliveries pending',
      detail: `Delivery is pending for ${input.pendingWebhooks} webhook ${input.pendingWebhooks === 1 ? 'destination' : 'destinations'}.`,
    })
  }

  if (input.tenantRiskCount > 0) {
    actions.push({
      key: 'tenant-risk',
      icon: Users,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Tenant access review',
      detail: `${input.tenantRiskCount} ${input.tenantRiskCount === 1 ? 'workspace' : 'workspaces'} pending activation.`,
    })
  }

  if (input.staleTelemetryIssues > 0) {
    actions.push({
      key: 'telemetry-errors',
      icon: RefreshCw,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Telemetry unavailable',
      detail: `${input.staleTelemetryIssues} dashboard data ${input.staleTelemetryIssues === 1 ? 'source' : 'sources'} failed to load.`,
    })
  }

  return actions
}
