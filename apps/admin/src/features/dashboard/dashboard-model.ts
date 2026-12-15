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

export type NextActionSeverity = 'critical' | 'warning'

export type NextActionRow = {
  key: string
  icon: ComponentType<{ className?: string }>
  tone: string
  title: string
  detail: string
  severity: NextActionSeverity
  priority: number
}

/** Health refetches every 60s; a sample older than two polls is stale. */
export const HEALTH_STALE_THRESHOLD_MS = 120_000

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
  if (status === 'missing') return 'secondary'
  return 'destructive'
}

export function getStatusTone(status: string) {
  if (status === 'ok') return 'text-emerald-700 dark:text-emerald-400'
  if (status === 'missing') return 'text-amber-700 dark:text-amber-400'
  if (status === 'error') return 'text-destructive'
  return 'text-muted-foreground'
}

export function formatRelativeTime(timestamp: string | undefined, nowMs: number = Date.now()) {
  if (!timestamp) return 'No health sample yet'

  const sampledAt = new Date(timestamp).getTime()
  if (Number.isNaN(sampledAt)) return 'Invalid health timestamp'

  const diffSeconds = Math.max(0, Math.round((nowMs - sampledAt) / 1000))
  if (diffSeconds < 60) return `${diffSeconds}s ago`

  const diffMinutes = Math.round(diffSeconds / 60)
  if (diffMinutes < 60) return `${diffMinutes}m ago`

  const diffHours = Math.round(diffMinutes / 60)
  return `${diffHours}h ago`
}

export function isHealthSampleStale(timestamp: string | undefined, nowMs: number = Date.now()) {
  if (!timestamp) return true

  const sampledAt = new Date(timestamp).getTime()
  if (Number.isNaN(sampledAt)) return true

  return Math.abs(nowMs - sampledAt) > HEALTH_STALE_THRESHOLD_MS
}

function statusToScore(status: string) {
  if (status === 'ok') return 100
  if (status === 'missing') return 50
  if (status === 'error') return 0
  return 25
}

export function scoreToReadiness(score: number) {
  if (score >= 90) return 'Production ready'
  if (score >= 70) return 'Watch closely'
  return 'Action required'
}

export function scoreToBarClass(score: number) {
  if (score >= 90) return 'bg-emerald-500'
  if (score >= 70) return 'bg-amber-500'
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

/**
 * Worst subsystem wins over the headline status: a probe that reports `ok`
 * while a binding errors or is missing must not render as Stable.
 */
export function getEffectiveHealthStatus(
  health: HealthStatus | undefined,
  serviceRows: ServiceRow[]
): HealthStatus['status'] | undefined {
  if (!health) return undefined
  if (serviceRows.some((service) => service.status === 'error')) return 'unhealthy'
  if (serviceRows.some((service) => service.status !== 'ok')) return 'degraded'
  return health.status
}

export type ServiceSummary = ReturnType<typeof summarizeServices>

/**
 * Readiness is capped by the worst binding and by sample freshness, so a
 * single missing or errored binding can never average out to
 * "Production ready" (5 ok + 1 missing used to score 92).
 */
export function summarizeServices(
  serviceRows: ServiceRow[],
  options: { healthAvailable: boolean; stale: boolean }
) {
  const healthyServices = serviceRows.filter((service) => service.status === 'ok').length
  const degradedServices = serviceRows.filter((service) => service.status !== 'ok')
  const errorServices = serviceRows.filter((service) => service.status === 'error')
  const missingServices = serviceRows.filter((service) => service.status === 'missing')
  const unknownServices = serviceRows.filter(
    (service) =>
      service.status !== 'ok' && service.status !== 'missing' && service.status !== 'error'
  )
  const rawScore =
    serviceRows.length > 0
      ? Math.round(
          serviceRows.reduce((total, service) => total + statusToScore(service.status), 0) /
            serviceRows.length
        )
      : 0

  let readinessScore = rawScore
  if (!options.healthAvailable || errorServices.length > 0 || unknownServices.length > 0) {
    readinessScore = Math.min(readinessScore, 49)
  } else if (missingServices.length > 0 || options.stale) {
    readinessScore = Math.min(readinessScore, 69)
  }

  const slowestService = serviceRows
    .filter((service) => typeof service.latencyMs === 'number')
    .sort((a, b) => (b.latencyMs ?? 0) - (a.latencyMs ?? 0))[0]

  return {
    healthyServices,
    degradedServices,
    errorServices,
    missingServices,
    unknownServices,
    readinessScore,
    readinessLabel: scoreToReadiness(readinessScore),
    slowestService,
  }
}

export function formatSlowestServiceLabel(service: ServiceRow | undefined) {
  return service ? `${service.name} ${service.latencyLabel}` : 'No latency samples'
}

export type TenantSummary = ReturnType<typeof summarizeTenants>

/**
 * Unavailable sources yield null counts, never zero: zero is a claim about
 * the fleet, null means "we do not know".
 */
export function summarizeTenants(tenants: Tenant[] | undefined) {
  if (!tenants) {
    return {
      available: false,
      totalTenants: null,
      activeTenants: null,
      suspendedTenants: null,
      totalTenantUsers: null,
      tenantCoverage: null,
      tenantRiskCount: null,
      topTenants: undefined,
    }
  }

  const totalTenants = tenants.length
  const activeTenants = tenants.filter((tenant) => tenant.status === 'active').length
  const suspendedTenants = tenants.filter((tenant) => tenant.status === 'suspended').length
  const totalTenantUsers = tenants.every((tenant) => typeof tenant.userCount === 'number')
    ? tenants.reduce((total, tenant) => total + (tenant.userCount ?? 0), 0)
    : null
  const topTenants = tenants
    .slice()
    .sort((a, b) => (b.userCount ?? 0) - (a.userCount ?? 0))
    .slice(0, 6)

  return {
    available: true,
    totalTenants,
    activeTenants,
    suspendedTenants,
    totalTenantUsers,
    tenantCoverage: totalTenants > 0 ? Math.round((activeTenants / totalTenants) * 100) : 0,
    // Suspension is an explicit access decision. Only unexpected states need review.
    tenantRiskCount: totalTenants - activeTenants - suspendedTenants,
    topTenants,
  }
}

export type ContentSummary = ReturnType<typeof summarizeContent>

export function summarizeContent(stats: SystemStats | undefined) {
  if (!stats) {
    return {
      available: false,
      publishedEntries: null,
      totalEntries: null,
      collectionCount: null,
      publishCoverage: null,
    }
  }

  const totalEntries = stats.entries
  const publishedEntries = Math.min(stats.publishedEntries, totalEntries)

  return {
    available: true,
    publishedEntries,
    totalEntries,
    collectionCount: stats.collections,
    publishCoverage: totalEntries > 0 ? Math.round((publishedEntries / totalEntries) * 100) : 0,
  }
}

export type WebhookSummary = ReturnType<typeof summarizeWebhooks>

export function summarizeWebhooks(webhooks: WebhookStatusSummary | undefined) {
  if (!webhooks) {
    return {
      available: false,
      webhookCount: null,
      enabledWebhooks: null,
      failedWebhooks: null,
      pendingWebhooks: null,
      deliveredWebhooks: null,
      blockedWebhooks: null,
    }
  }

  const failedWebhooks = webhooks.failed
  const pendingWebhooks = webhooks.pending

  return {
    available: true,
    webhookCount: webhooks.total,
    enabledWebhooks: webhooks.enabled,
    failedWebhooks,
    pendingWebhooks,
    deliveredWebhooks: webhooks.delivered,
    blockedWebhooks: failedWebhooks + pendingWebhooks,
  }
}

export type AssetUsageTotals = ReturnType<typeof summarizeAssetUsage>

export function summarizeAssetUsage(assets: AssetUsageSummary | undefined) {
  if (!assets) {
    return {
      available: false,
      assetUsageByTenantId: new Map<string, AssetUsageSummary>(),
      // The summary endpoint is single-tenant shaped (`tenantId || 'global'`
      // server-side): totals below describe ONLY this scope, never the fleet.
      scopeTenantId: null,
      totalMediaBytes: null,
      totalMediaAssets: null,
    }
  }

  return {
    available: true,
    assetUsageByTenantId: new Map([[assets.tenantId, assets]]),
    scopeTenantId: assets.tenantId,
    totalMediaBytes: assets.totalBytes,
    totalMediaAssets: assets.assetCount,
  }
}

/**
 * The open-issue total is only meaningful when every contributing source
 * loaded. Partial totals masquerade as "all clear", so they are not shown.
 */
export function resolveOpenIssueCount(input: {
  countable: boolean
  degradedCount: number
  tenantRiskCount: number | null
  failedWebhooks: number | null
  pendingWebhooks: number | null
  staleTelemetryIssues: number
}): number | null {
  if (!input.countable) return null
  if (
    input.tenantRiskCount === null ||
    input.failedWebhooks === null ||
    input.pendingWebhooks === null
  ) {
    return null
  }

  return (
    input.degradedCount +
    input.tenantRiskCount +
    input.failedWebhooks +
    input.pendingWebhooks +
    input.staleTelemetryIssues
  )
}

function slugifyLabel(label: string) {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function buildIssueRows(input: {
  degradedServices: ServiceRow[]
  failedWebhooks: number | null
  staleTelemetryIssues: number
  unavailableSources: string[]
  healthStale: boolean
}) {
  const issueRows: IssueRow[] = input.unavailableSources.map((source) => ({
    key: `${slugifyLabel(source)}-unavailable`,
    label: `${source} unavailable`,
    detail: 'No data loaded — this check cannot pass until the source responds.',
    tone: 'text-amber-700 dark:text-amber-400',
  }))

  issueRows.push(
    ...input.degradedServices.map((service) => ({
      key: service.key,
      label: service.name,
      detail: `${service.binding} reports ${service.status}`,
      tone: getStatusTone(service.status),
    }))
  )

  if (input.failedWebhooks !== null && input.failedWebhooks > 0) {
    issueRows.push({
      key: 'webhook-failures',
      label: 'Webhook failures',
      detail: `Latest delivery failed for ${input.failedWebhooks} ${input.failedWebhooks === 1 ? 'destination' : 'destinations'}`,
      tone: 'text-destructive',
    })
  }

  if (input.healthStale) {
    issueRows.push({
      key: 'stale-health-sample',
      label: 'Stale health sample',
      detail:
        'Latest health sample is over 2 minutes old — readiness may not reflect current bindings.',
      tone: 'text-amber-700 dark:text-amber-400',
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

/**
 * Next actions in the order an operator should work them: reconnect missing
 * data first (nothing else can be trusted), then errored bindings, unknown
 * probes, failed deliveries, missing bindings, stale samples, pending
 * deliveries, and tenant risk last.
 */
export function buildNextActions(input: {
  degradedServices: ServiceRow[]
  failedWebhooks: number | null
  pendingWebhooks: number | null
  tenantRiskCount: number | null
  unavailableSources: string[]
  staleTelemetryIssues: number
  healthAvailable: boolean
  healthStale: boolean
}) {
  const actions: NextActionRow[] = []

  if (input.unavailableSources.length > 0 || input.staleTelemetryIssues > 0) {
    actions.push({
      key: 'data-unavailable',
      icon: RefreshCw,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Reconnect dashboard data',
      detail:
        input.unavailableSources.length > 0
          ? `${input.unavailableSources.join(', ')} unavailable — counts below may be incomplete. Refresh to retry before trusting green status.`
          : `${input.staleTelemetryIssues} dashboard source failed to load — showing last known data. Refresh to retry.`,
      severity: 'critical',
      priority: 0,
    })
  }

  for (const service of input.degradedServices) {
    if (service.status === 'error') {
      actions.push({
        key: service.key,
        icon: AlertTriangle,
        tone: getStatusTone(service.status),
        title: `${service.name}: ${getServiceAction(service.status)}`,
        detail: `${service.binding} reports ${service.status}. ${service.detail}.`,
        severity: 'critical',
        priority: 10,
      })
    }
  }

  // Unknown probes are only actionable individually when health itself
  // loaded; when it did not, the reconnect action above already says so.
  if (input.healthAvailable) {
    for (const service of input.degradedServices) {
      if (service.status !== 'ok' && service.status !== 'missing' && service.status !== 'error') {
        actions.push({
          key: service.key,
          icon: RefreshCw,
          tone: getStatusTone(service.status),
          title: `${service.name}: ${getServiceAction(service.status)}`,
          detail: `${service.binding} reports ${service.status}. ${service.detail}.`,
          severity: 'warning',
          priority: 20,
        })
      }
    }
  }

  if (input.failedWebhooks !== null && input.failedWebhooks > 0) {
    actions.push({
      key: 'webhook-failures',
      icon: AlertTriangle,
      tone: 'text-destructive',
      title: 'Webhook delivery failures',
      detail: `Review the latest failure at ${input.failedWebhooks} webhook ${input.failedWebhooks === 1 ? 'destination' : 'destinations'}.`,
      severity: 'critical',
      priority: 30,
    })
  }

  for (const service of input.degradedServices) {
    if (service.status === 'missing') {
      actions.push({
        key: service.key,
        icon: AlertTriangle,
        tone: getStatusTone(service.status),
        title: `${service.name}: ${getServiceAction(service.status)}`,
        detail: `${service.binding} reports ${service.status}. ${service.detail}.`,
        severity: 'warning',
        priority: 40,
      })
    }
  }

  if (input.healthStale && input.healthAvailable) {
    actions.push({
      key: 'stale-health-sample',
      icon: Clock,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Health sample is stale',
      detail: 'Refresh health before trusting readiness — the latest sample is over 2 minutes old.',
      severity: 'warning',
      priority: 50,
    })
  }

  if (input.pendingWebhooks !== null && input.pendingWebhooks > 0) {
    actions.push({
      key: 'webhook-pending',
      icon: Clock,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Webhook deliveries pending',
      detail: `Delivery is pending for ${input.pendingWebhooks} webhook ${input.pendingWebhooks === 1 ? 'destination' : 'destinations'}.`,
      severity: 'warning',
      priority: 60,
    })
  }

  if (input.tenantRiskCount !== null && input.tenantRiskCount > 0) {
    actions.push({
      key: 'tenant-risk',
      icon: Users,
      tone: 'text-amber-700 dark:text-amber-400',
      title: 'Tenant access review',
      detail: `${input.tenantRiskCount} ${input.tenantRiskCount === 1 ? 'workspace has' : 'workspaces have'} an unknown status.`,
      severity: 'warning',
      priority: 70,
    })
  }

  return actions.sort((a, b) => a.priority - b.priority)
}
