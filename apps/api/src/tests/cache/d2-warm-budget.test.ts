import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}
vi.mock('@/observability/logger', () => ({ logger, redactSensitiveText: (t: string) => t }))

const tenantsRepository = { findAll: vi.fn() }
const mockFindAllCollections = vi.fn()
const collectionsRepository = {
  findAll: mockFindAllCollections,
  findAllWithTruncation: vi.fn(async (...args: unknown[]) => ({
    rows: await (mockFindAllCollections as unknown as (...a: unknown[]) => Promise<unknown[]>)(
      ...args
    ),
    truncated: false,
  })),
}
const publicService = {
  getCollectionList: vi.fn(),
  getSingletonEntry: vi.fn(),
}
vi.mock('@/tenants/tenants.repository', () => ({ tenantsRepository }))
vi.mock('@/collections/collections.repository', () => ({ collectionsRepository }))
vi.mock('@/public/public.service', () => ({ publicService }))
vi.mock('cloudflare:workers', () => ({
  env: {
    DB: mockDb,
    CACHE: mockKv,
    MEDIA: {},
    BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters-long',
  },
}))
vi.mock('@/auth/auth', () => ({
  createAuth: vi.fn(() => ({
    handler: vi.fn(() => new Response('Not Found', { status: 404 })),
    api: { getSession: vi.fn(async () => null) },
  })),
  createAuthForEnv: vi.fn(() => ({
    handler: vi.fn(() => new Response('Not Found', { status: 404 })),
    api: { getSession: vi.fn(async () => null) },
  })),
}))

const { warmPublicCache } = await import('../../cache/cache-warming')

/**
 * Cloudflare allows 1,000 subrequests per request and one warmed collection costs a KV get
 * plus (on a miss) D1 reads and KV puts, so a single warming pass must stay well under a few
 * hundred collections. 200 is the ceiling this lane commits to; the exact budget lives in
 * cache-warming.ts.
 */
const AGGREGATE_CEILING = 200

const mockDb = { prepare: vi.fn() } as never
const mockKv = {
  get: vi.fn().mockResolvedValue(null),
  put: vi.fn().mockResolvedValue(undefined),
} as unknown as KVNamespace

function collections(count: number, prefix = 'c') {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    slug: `${prefix}-slug-${i}`,
    singleton: false,
    defaultLocale: 'en',
  }))
}

describe('d2: cache warming aggregate budget', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    publicService.getCollectionList.mockResolvedValue({ success: true, data: {} })
    publicService.getSingletonEntry.mockResolvedValue({ success: true, data: {} })
  })

  it('bounds a single tenant fan-out and reports what it shed', async () => {
    const getCollectionList = vi.fn().mockResolvedValue({ success: true, data: {} })
    const result = await warmPublicCache({
      db: mockDb,
      kv: mockKv,
      getCollections: async () => collections(400),
      getCollectionList,
      getSingletonEntry: vi.fn(),
    })

    expect(getCollectionList.mock.calls.length).toBeLessThanOrEqual(AGGREGATE_CEILING)
    expect(result.shed).toBeGreaterThan(0)
    expect(logger.warn).toHaveBeenCalledWith(
      'cache_warm_budget_exhausted',
      expect.objectContaining({ shed: result.shed })
    )
  })

  it('caps total warming across all tenants, not per tenant', async () => {
    const { warmPublicCacheInBackground, resetPublicCacheWarmingState } = await import('@/app')
    resetPublicCacheWarmingState()

    const tenantIds = ['t1', 't2', 't3', 't4', 't5']
    tenantsRepository.findAll.mockResolvedValue(tenantIds.map((id) => ({ id, slug: id })))
    collectionsRepository.findAll.mockResolvedValue(collections(100))

    const waitUntil = vi.fn((p: Promise<unknown>) => p)
    warmPublicCacheInBackground(
      { DB: mockDb, CACHE: mockKv, MEDIA: {}, EDGE_CACHE_WARMING: '1' } as unknown as Env,
      { waitUntil } as unknown as ExecutionContext
    )
    const pending = waitUntil.mock.calls[0]?.[0] as Promise<unknown> | undefined
    expect(pending).toBeDefined()
    await pending

    expect(publicService.getCollectionList.mock.calls.length).toBeLessThanOrEqual(AGGREGATE_CEILING)
    expect(logger.warn).toHaveBeenCalledWith(
      'public_cache_warming_budget_exhausted',
      expect.objectContaining({ tenants: tenantIds.length })
    )
  })

  it('keeps warming tenant-scoped when the budget covers every tenant', async () => {
    const { warmPublicCacheInBackground, resetPublicCacheWarmingState } = await import('@/app')
    resetPublicCacheWarmingState()

    tenantsRepository.findAll.mockResolvedValue([{ id: 't1' }, { id: 't2' }])
    collectionsRepository.findAll.mockResolvedValue(collections(2))

    const waitUntil = vi.fn((p: Promise<unknown>) => p)
    warmPublicCacheInBackground(
      { DB: mockDb, CACHE: mockKv, MEDIA: {}, EDGE_CACHE_WARMING: '1' } as unknown as Env,
      { waitUntil } as unknown as ExecutionContext
    )
    const pending = waitUntil.mock.calls[0]?.[0] as Promise<unknown> | undefined
    expect(pending).toBeDefined()
    await pending

    const tenantIds = publicService.getCollectionList.mock.calls.map(
      ([args]) => (args as { tenantId?: string }).tenantId
    )
    expect(collectionsRepository.findAllWithTruncation).toHaveBeenCalledTimes(2)
    expect(tenantIds).toEqual(['t1', 't1', 't2', 't2'])
  })
})
