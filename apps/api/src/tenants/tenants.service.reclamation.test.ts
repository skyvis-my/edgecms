import { beforeEach, describe, expect, it, vi } from 'bun:test'

/**
 * R6-P: deleting a tenant must reclaim what the repo already has machinery for
 * (CDN tag purge, KV tag invalidation) and must make the residue it cannot
 * reclaim loud — without ever turning a committed delete into a failed response.
 *
 * Every external surface the delete path touches is a fake: the CDN purge
 * service, the invalidation service, the collection/asset repositories and the
 * tenant repository. Nothing here reaches D1, KV or the Cloudflare API.
 */

vi.mock('@/observability/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@/observability/metrics', () => ({ incrementMetric: vi.fn() }))
vi.mock('@/auth/rbac.service', () => ({
  rbacService: { seedBuiltInRoles: vi.fn(async () => undefined) },
}))
vi.mock('./cors-cache', () => ({ invalidateCorsCache: vi.fn() }))
vi.mock('./tenants.repository', () => ({
  tenantsRepository: {
    findById: vi.fn(),
    deleteById: vi.fn(),
    getResources: vi.fn(),
  },
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findAll: vi.fn() },
}))
vi.mock('@/assets/assets.repository', () => {
  const assetsRepository = {
    summarizeUsage: vi.fn(),
    findAll: vi.fn(),
    // Delegates to the findAll mock so existing mockResolvedValue setups
    // keep driving the truncation-aware reader shape.
    findAllWithTruncation: vi.fn(async (...args: unknown[]) => ({
      rows: await (assetsRepository.findAll as (...a: unknown[]) => Promise<unknown[]>)(...args),
      truncated: false,
    })),
  }
  return { assetsRepository }
})
vi.mock('@/cache/cdn-purge.service', () => ({
  cdnPurgeService: { purgeCloudflareCacheTags: vi.fn() },
}))
vi.mock('@/cache/invalidation.service', () => ({ invalidateByTags: vi.fn() }))

import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { invalidateByTags } from '@/cache/invalidation.service'
import { collectionsRepository } from '@/collections/collections.repository'
import { assetsRepository } from '@/assets/assets.repository'
import { tenantsRepository } from './tenants.repository'
import { tenantsService } from './tenants.service'

const db = {} as Database
const kv = { get: vi.fn(), put: vi.fn(), delete: vi.fn() } as unknown as KVNamespace
const workerEnv = { CF_API_TOKEN: 'token', CLOUDFLARE_ZONE_ID: 'zone' } as Partial<Env>

const mockPurge = cdnPurgeService.purgeCloudflareCacheTags as unknown as ReturnType<typeof vi.fn>
const mockInvalidate = invalidateByTags as unknown as ReturnType<typeof vi.fn>
const mockFindCollections = collectionsRepository.findAll as unknown as ReturnType<typeof vi.fn>
const mockSummarizeAssets = assetsRepository.summarizeUsage as unknown as ReturnType<typeof vi.fn>
const mockFindAssets = assetsRepository.findAll as unknown as ReturnType<typeof vi.fn>
const mockDeleteRow = tenantsRepository.deleteById as unknown as ReturnType<typeof vi.fn>
const mockFindById = tenantsRepository.findById as unknown as ReturnType<typeof vi.fn>
const mockGetResources = tenantsRepository.getResources as unknown as ReturnType<typeof vi.fn>
const mockWarn = logger.warn as unknown as ReturnType<typeof vi.fn>

function warnNames(): string[] {
  return mockWarn.mock.calls.map((call) => String(call[0]))
}

function warnEvent(name: string): unknown[] | undefined {
  return mockWarn.mock.calls.find((call) => call[0] === name)
}

beforeEach(() => {
  vi.clearAllMocks()
  // Re-arm: clearAllMocks drops call history, and sibling suites in the same
  // process can reset implementations, so pin the happy path for every read.
  mockFindById.mockResolvedValue({
    id: 'tenant-1',
    slug: 'acme',
    name: 'Acme',
    status: 'active',
    localeCatalog: ['en', 'fr'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  mockDeleteRow.mockResolvedValue(true)
  mockGetResources.mockResolvedValue(undefined)
  mockFindCollections.mockResolvedValue([
    { id: 'col-1', slug: 'posts' },
    { id: 'col-2', slug: 'pages' },
  ])
  mockSummarizeAssets.mockResolvedValue({ tenantId: 'tenant-1', assetCount: 7, totalBytes: 4096 })
  mockFindAssets.mockResolvedValue([
    { id: 'asset-1', variants: [] },
    { id: 'asset-2', variants: [] },
  ])
  mockPurge.mockResolvedValue({
    success: true,
    outcome: 'purged',
    skipped: false,
    tagsPurged: ['collection:col-1'],
    tagsRequested: 1,
    requests: 1,
  })
  mockInvalidate.mockResolvedValue({ invalidatedKeys: ['tenant-1:snapshot:posts:en:list'] })
})

describe('tenantsService.deleteById reclamation', () => {
  it('purges the CDN and bumps KV exactly once each for the deleted tenant', async () => {
    const result = await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })

    expect(result.success).toBe(true)
    expect(mockPurge).toHaveBeenCalledTimes(1)
    expect(mockInvalidate).toHaveBeenCalledTimes(1)

    // Both tag forms the read side writes: the mirror tag (collection id) and
    // the response Cache-Tag (collection slug), plus the immutable asset tags.
    const purgedTags = mockPurge.mock.calls[0]?.[1] as string[]
    expect(purgedTags).toEqual(
      expect.arrayContaining(['collection:col-1', 'collection:posts', 'asset:asset-1'])
    )
    expect(mockPurge.mock.calls[0]?.[0]).toBe(workerEnv)

    // KV invalidation is driven by the cache_tags mirror index, which is keyed
    // by collection/entry ids only — neither the response slug tag nor the
    // asset tag exists there, so they must not be sent to it.
    expect(mockInvalidate.mock.calls[0]?.[0]).toBe(db)
    expect(mockInvalidate.mock.calls[0]?.[1]).toBe(kv)
    const invalidatedTags = mockInvalidate.mock.calls[0]?.[2] as string[]
    expect(invalidatedTags).toEqual(expect.arrayContaining(['collection:col-1', 'collection:col-2']))
    expect(invalidatedTags).not.toContain('collection:posts')
    expect(invalidatedTags.some((tag) => tag.startsWith('asset:'))).toBe(false)
    expect(invalidatedTags.some((tag) => tag.startsWith('locale:'))).toBe(false)
  })

  it('still deletes the tenant and runs KV invalidation when the CDN purge throws', async () => {
    mockPurge.mockRejectedValueOnce(new Error('cloudflare 503'))

    const result = await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })

    expect(result.success).toBe(true)
    if (result.success) expect(result.data).toEqual({ id: 'tenant-1' })
    expect(mockDeleteRow).toHaveBeenCalledTimes(1)
    expect(mockInvalidate).toHaveBeenCalledTimes(1)
    expect(warnNames()).toContain('tenant_delete_cdn_purge_failed')
  })

  it('still deletes the tenant when the purge reports a skipped or incomplete outcome', async () => {
    mockPurge.mockResolvedValueOnce({
      success: false,
      outcome: 'skipped',
      skipped: true,
      reason: 'missing_cf_api_token',
      tagsPurged: [],
      tagsRequested: 4,
      requests: 0,
    })

    const result = await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })

    expect(result.success).toBe(true)
    expect(mockInvalidate).toHaveBeenCalledTimes(1)
    expect(warnNames()).toContain('tenant_delete_cdn_purge_incomplete')
  })

  it('reports the orphaned asset rows left behind with a nonzero count', async () => {
    const result = await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })
    expect(result.success).toBe(true)

    const orphan = warnEvent('tenant_delete_orphaned_assets')
    expect(orphan).toBeDefined()
    expect(orphan?.[1]).toMatchObject({
      tenantId: 'tenant-1',
      assetCount: 7,
      assetBytes: 4096,
      r2Prefix: 'tenants/tenant-1/assets/',
    })
  })

  it('reports the permanently orphaned KV version counters', async () => {
    await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })

    const orphan = warnEvent('tenant_delete_kv_counters_orphaned')
    expect(orphan).toBeDefined()
    // 2 collections x 2 catalog locales: the cheap upper bound of the
    // `{tenantId}:version:{collection}:{locale}` keys written for this tenant,
    // which have no TTL and outlive every sweeper.
    expect(orphan?.[1]).toMatchObject({ tenantId: 'tenant-1', versionKeys: 4 })
  })

  it('issues no purge and no invalidation when the row delete does not happen', async () => {
    mockDeleteRow.mockResolvedValueOnce(false)

    const result = await tenantsService.deleteById(db, 'missing-tenant', undefined, {
      kv,
      env: workerEnv,
    })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('NOT_FOUND')
    expect(mockPurge).not.toHaveBeenCalled()
    expect(mockInvalidate).not.toHaveBeenCalled()
    expect(warnNames()).not.toContain('tenant_delete_orphaned_assets')
  })

  it('completes the delete and logs the skipped teardown when no bindings are supplied', async () => {
    const result = await tenantsService.deleteById(db, 'tenant-1')

    expect(result.success).toBe(true)
    expect(mockPurge).not.toHaveBeenCalled()
    expect(mockInvalidate).not.toHaveBeenCalled()
    const reasons = mockWarn.mock.calls
      .filter((call) => call[0] === 'tenant_delete_cache_teardown_skipped')
      .map((call) => (call[1] as { reason?: string })?.reason)
    expect(reasons).toEqual(expect.arrayContaining(['missing_env_binding', 'missing_kv_binding']))
  })

  it('states what was not reclaimed when no deprovision credentials are supplied', async () => {
    mockGetResources.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      d1DatabaseId: 'd1-1',
      kvNamespaceId: 'kv-1',
      r2BucketName: 'r2-1',
    })

    const result = await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })

    expect(result.success).toBe(true)
    const honest = warnEvent('tenant_delete_skipped_cloudflare_deprovision')
    expect(honest).toBeDefined()
    expect(honest?.[1]).toMatchObject({ tenantId: 'tenant-1', leftBehind: expect.any(String) })
    expect(warnNames()).not.toContain('tenant_delete_without_deprovision')
  })

  it('keeps the other reclamation steps alive when a pre-delete scope read fails', async () => {
    mockFindCollections.mockRejectedValueOnce(new Error('d1 timeout'))

    const result = await tenantsService.deleteById(db, 'tenant-1', undefined, { kv, env: workerEnv })

    expect(result.success).toBe(true)
    expect(mockDeleteRow).toHaveBeenCalledTimes(1)
    expect(warnNames()).toContain('tenant_delete_scope_collect_failed')
    // The collections index is gone, so there is nothing tag-shaped to bump —
    // but the asset tags the second read still produced are worth purging.
    expect(mockInvalidate).not.toHaveBeenCalled()
    const purgedTags = mockPurge.mock.calls[0]?.[1] as string[]
    expect(purgedTags).toEqual(expect.arrayContaining(['asset:asset-1']))
    expect(purgedTags.some((tag) => tag.startsWith('collection:'))).toBe(false)
  })
})
