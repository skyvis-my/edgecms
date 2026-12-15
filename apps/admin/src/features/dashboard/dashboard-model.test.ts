import { describe, expect, it } from 'bun:test'
import { Database } from 'lucide-react'
import {
  buildIssueRows,
  buildNextActions,
  buildServiceRows,
  getEffectiveHealthStatus,
  isHealthSampleStale,
  resolveOpenIssueCount,
  summarizeAssetUsage,
  summarizeContent,
  summarizeServices,
  summarizeTenants,
  summarizeWebhooks,
  type HealthStatus,
  type ServiceRow,
} from './dashboard-model'

const NOW = new Date('2026-12-13T12:00:00.000Z').getTime()

function makeHealth(overrides: Partial<HealthStatus> = {}): HealthStatus {
  return {
    status: 'ok',
    timestamp: new Date(NOW).toISOString(),
    version: '0.2.0',
    subsystems: {
      database: { status: 'ok', latencyMs: 12 },
      cache: { status: 'ok', latencyMs: 3 },
      media: 'ok',
      assets: 'ok',
      scheduler: 'ok',
      webhooks: 'ok',
    },
    ...overrides,
  }
}

function makeRow(key: string, status: string): ServiceRow {
  return {
    key,
    name: key,
    owner: 'owner',
    binding: key.toUpperCase(),
    icon: Database,
    subsystem: status,
    detail: 'detail',
    status,
    latencyLabel: null,
    latencyMs: null,
  }
}

function rowsWith(statusByKey: Record<string, string>): ServiceRow[] {
  const all = ['database', 'cache', 'media', 'assets', 'scheduler', 'webhooks']
  return all.map((key) => makeRow(key, statusByKey[key] ?? 'ok'))
}

describe('readiness must not look production-ready on a degraded fleet', () => {
  it('caps the score below production-ready when one binding is missing', () => {
    const summary = summarizeServices(rowsWith({ cache: 'missing' }), {
      healthAvailable: true,
      stale: false,
    })

    expect(summary.readinessScore).toBeLessThan(90)
    expect(summary.readinessLabel).not.toBe('Production ready')
    expect(summary.missingServices).toHaveLength(1)
  })

  it('caps the score to Action required when one binding errors', () => {
    const summary = summarizeServices(rowsWith({ media: 'error' }), {
      healthAvailable: true,
      stale: false,
    })

    expect(summary.readinessScore).toBeLessThanOrEqual(49)
    expect(summary.readinessLabel).toBe('Action required')
  })

  it('caps the score when a subsystem is unknown', () => {
    const summary = summarizeServices(rowsWith({ database: 'unknown' }), {
      healthAvailable: true,
      stale: false,
    })

    expect(summary.readinessScore).toBeLessThanOrEqual(49)
    expect(summary.unknownServices).toHaveLength(1)
  })

  it('does not read as ready when the health sample is stale', () => {
    const summary = summarizeServices(rowsWith({}), { healthAvailable: true, stale: true })

    expect(summary.readinessScore).toBeLessThan(90)
    expect(summary.readinessLabel).not.toBe('Production ready')
  })

  it('is production-ready only when every binding is ok and the sample is fresh', () => {
    const summary = summarizeServices(rowsWith({}), { healthAvailable: true, stale: false })

    expect(summary.readinessScore).toBe(100)
    expect(summary.readinessLabel).toBe('Production ready')
  })

  it('treats a missing health sample as stale and caps readiness', () => {
    expect(isHealthSampleStale(new Date(NOW + 300_000).toISOString(), NOW)).toBe(true)
    expect(isHealthSampleStale(undefined, NOW)).toBe(true)
    expect(isHealthSampleStale('not-a-date', NOW)).toBe(true)
    expect(isHealthSampleStale(new Date(NOW - 30_000).toISOString(), NOW)).toBe(false)
    expect(isHealthSampleStale(new Date(NOW - 3_600_000).toISOString(), NOW)).toBe(true)
  })
})

describe('effective health status trusts subsystems over the headline status', () => {
  it('reports unhealthy when any subsystem errors even if the headline says ok', () => {
    const health = makeHealth()
    const rows = buildServiceRows({
      ...health,
      subsystems: { ...health.subsystems, media: 'error' },
    })

    expect(getEffectiveHealthStatus(health, rows)).toBe('unhealthy')
  })

  it('reports degraded when any subsystem is missing', () => {
    const health = makeHealth()
    const rows = buildServiceRows({
      ...health,
      subsystems: { ...health.subsystems, cache: 'missing' },
    })

    expect(getEffectiveHealthStatus(health, rows)).toBe('degraded')
  })

  it('marks every row unknown when there is no health sample', () => {
    const rows = buildServiceRows(undefined)

    expect(rows).toHaveLength(6)
    expect(rows.every((row) => row.status === 'unknown')).toBe(true)
    expect(getEffectiveHealthStatus(undefined, rows)).toBeUndefined()
  })
})

describe('missing data must not masquerade as zero', () => {
  it('returns null tenant counts when tenants have not loaded', () => {
    const summary = summarizeTenants(undefined)

    expect(summary.available).toBe(false)
    expect(summary.totalTenants).toBeNull()
    expect(summary.activeTenants).toBeNull()
    expect(summary.tenantRiskCount).toBeNull()
    expect(summary.tenantCoverage).toBeNull()
    expect(summary.totalTenantUsers).toBeNull()
  })

  it('returns null user totals when any tenant userCount is unknown', () => {
    const tenant = {
      id: 't1',
      name: 'Acme',
      slug: 'acme',
      status: 'active' as const,
      localeCatalog: ['en'],
      mediaUploadMaxBytes: 1024,
      mediaUploadMaxDimension: 1920,
      mediaAllowedMimeTypes: [],
      createdAt: '',
      updatedAt: '',
    }

    const summary = summarizeTenants([tenant])

    expect(summary.available).toBe(true)
    expect(summary.totalTenantUsers).toBeNull()
  })

  it('distinguishes an available empty summary from an unavailable one', () => {
    const empty = summarizeContent({ collections: 0, entries: 0, publishedEntries: 0 })
    const missing = summarizeContent(undefined)

    expect(empty.available).toBe(true)
    expect(empty.totalEntries).toBe(0)
    expect(missing.available).toBe(false)
    expect(missing.totalEntries).toBeNull()
    expect(missing.publishCoverage).toBeNull()
  })

  it('clamps publish coverage when published exceeds total', () => {
    const summary = summarizeContent({ collections: 1, entries: 10, publishedEntries: 20 })

    expect(summary.publishCoverage).toBe(100)
    expect(summary.publishedEntries).toBe(10)
  })

  it('returns null webhook counts when the summary has not loaded', () => {
    const summary = summarizeWebhooks(undefined)

    expect(summary.available).toBe(false)
    expect(summary.failedWebhooks).toBeNull()
    expect(summary.pendingWebhooks).toBeNull()
    expect(summary.blockedWebhooks).toBeNull()
  })

  it('names the single summary scope for asset usage, never a fleet total', () => {
    const scoped = summarizeAssetUsage({ tenantId: 't1', assetCount: 7, totalBytes: 2048 })
    expect(scoped.available).toBe(true)
    expect(scoped.scopeTenantId).toBe('t1')
    expect(scoped.assetUsageByTenantId.get('t1')?.assetCount).toBe(7)
    expect(scoped.assetUsageByTenantId.get('other-tenant')).toBeUndefined()

    const global = summarizeAssetUsage({ tenantId: 'global', assetCount: 1, totalBytes: 10 })
    expect(global.scopeTenantId).toBe('global')

    const missing = summarizeAssetUsage(undefined)
    expect(missing.available).toBe(false)
    expect(missing.scopeTenantId).toBeNull()
    expect(missing.totalMediaBytes).toBeNull()
  })

  it('refuses to produce an open-issue count while a source is unavailable', () => {
    expect(
      resolveOpenIssueCount({
        countable: false,
        degradedCount: 0,
        tenantRiskCount: 0,
        failedWebhooks: 0,
        pendingWebhooks: 0,
        staleTelemetryIssues: 1,
      })
    ).toBeNull()
  })
})

describe('next actions are prioritized, not a flat list', () => {
  it('orders errors before webhook failures before missing bindings before tenant risk', () => {
    const actions = buildNextActions({
      degradedServices: [
        makeRow('cache', 'missing'),
        makeRow('media', 'error'),
        makeRow('webhooks', 'error'),
      ],
      failedWebhooks: 2,
      pendingWebhooks: 3,
      tenantRiskCount: 1,
      unavailableSources: [],
      staleTelemetryIssues: 0,
      healthAvailable: true,
      healthStale: false,
    })

    expect(actions.map((action) => action.key)).toEqual([
      'media',
      'webhooks',
      'webhook-failures',
      'cache',
      'webhook-pending',
      'tenant-risk',
    ])
    expect(actions[0].severity).toBe('critical')
  })

  it('puts reconnecting unavailable data first and hides unknown counts', () => {
    const actions = buildNextActions({
      degradedServices: [makeRow('database', 'unknown')],
      failedWebhooks: null,
      pendingWebhooks: null,
      tenantRiskCount: null,
      unavailableSources: ['Content and webhook summary'],
      staleTelemetryIssues: 1,
      healthAvailable: false,
      healthStale: true,
    })

    expect(actions[0].key).toBe('data-unavailable')
    expect(actions.some((action) => action.key === 'webhook-failures')).toBe(false)
    expect(actions.some((action) => action.key === 'database')).toBe(false)
  })

  it('rows for unavailable sources appear in recent errors', () => {
    const rows = buildIssueRows({
      degradedServices: [],
      failedWebhooks: null,
      staleTelemetryIssues: 0,
      unavailableSources: ['Tenants'],
      healthStale: false,
    })

    expect(rows.map((row) => row.key)).toContain('tenants-unavailable')
  })
})
