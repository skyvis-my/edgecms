import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const kvService = {
  getCurrentVersion: vi.fn(),
  getVersionedKey: vi.fn(),
  getSnapshot: vi.fn(),
  putSnapshot: vi.fn(),
}
const snapshotService = {
  generateListSnapshot: vi.fn(),
  generateEntrySnapshot: vi.fn(),
  generateCacheTags: vi.fn(),
  storeCacheTags: vi.fn(),
}
const publicRepository = {
  findCollectionBySlug: vi.fn(),
  findFirstVisibleEntryForCollection: vi.fn(),
}
const computeDynamicTTL = vi.fn()
const assetsService = {
  getPublicVariant: vi.fn(),
  resolvePublicVariant: vi.fn(),
}

vi.mock('@/cache/kv.service', () => ({ kvService }))
vi.mock('@/cache/snapshot.service', () => ({ snapshotService }))
vi.mock('@/public/public.repository', () => ({ publicRepository }))
vi.mock('@/scheduling/ttl.service', () => ({ computeDynamicTTL }))
vi.mock('@/assets/assets.service', () => ({ assetsService }))

const { publicService } = await import(`./public.service?bypass=${Date.now()}`)

const db = {} as Database
const kv = {} as KVNamespace

function realGenerateCacheTags(collectionId: string, entryId?: string, locale?: string): string[] {
  const tags = [`collection:${collectionId}`]
  if (entryId) tags.push(`entry:${entryId}`)
  if (locale) tags.push(`locale:${locale}`)
  return tags
}

beforeEach(() => {
  vi.clearAllMocks()
  kvService.getCurrentVersion.mockResolvedValue(1)
  kvService.getVersionedKey.mockImplementation(
    (baseKey: string, version: number, scope?: string) =>
      scope ? `${scope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  )
  kvService.getSnapshot.mockResolvedValue(null)
  computeDynamicTTL.mockResolvedValue(3600)
  snapshotService.generateCacheTags.mockImplementation(realGenerateCacheTags)
  publicRepository.findCollectionBySlug.mockResolvedValue({
    id: 'c1',
    slug: 'posts',
    singleton: false,
    searchFields: null,
  })
})

describe('publicService dual Cache-Tag (slug + ID forms)', () => {
  it('list miss emits both slug-based and ID-based tags and stores tags against the base key', async () => {
    snapshotService.generateListSnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entries: [],
    })

    const result = await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'posts',
      locale: 'en',
      page: 1,
      perPage: 20,
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    const tags = result.data.cache.cacheTag.split(',')
    expect(tags).toContain('collection:posts')
    expect(tags).toContain('collection:c1')
    expect(tags).toContain('locale:en')

    // Tag rows key: tenant-scoped BASE key, no version prefix.
    const storeArgs = snapshotService.storeCacheTags.mock.calls[0] as unknown[]
    expect(storeArgs[1]).toMatch(/^t1:snapshot:posts:en:list:1:20:/)
    expect(storeArgs[1]).not.toContain(':v1:')
    expect(storeArgs[2]).toEqual(['collection:c1', 'locale:en'])

    // KV write stays versioned and embeds the ID tags for hit-path dual tagging.
    const putArgs = kvService.putSnapshot.mock.calls[0] as unknown[]
    expect(putArgs[1]).toMatch(/^t1:v1:snapshot:posts:en:list:1:20:/)
    expect((putArgs[2] as { cache: { tags: string[] } }).cache.tags).toEqual([
      'collection:c1',
      'locale:en',
    ])
  })

  it('list KV hit dual-tags from embedded tags without any collection D1 read', async () => {
    kvService.getSnapshot.mockResolvedValue({
      entries: [],
      cache: { dynamicTTL: 3600, browserTTL: 60, cdnTTL: 300, tags: ['collection:c1', 'locale:en'] },
    })

    const result = await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'posts',
      locale: 'en',
      page: 1,
      perPage: 20,
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    const tags = result.data.cache.cacheTag.split(',')
    expect(tags).toContain('collection:posts')
    expect(tags).toContain('collection:c1')
    expect(publicRepository.findCollectionBySlug).not.toHaveBeenCalled()
    expect(kvService.putSnapshot).not.toHaveBeenCalled()
    expect(snapshotService.storeCacheTags).not.toHaveBeenCalled()
    // Embedded TTLs reused on hit
    expect(result.data.cache.browserTTL).toBe(60)
    expect(result.data.cache.cdnTTL).toBe(300)
  })

  it('entry miss requested by slug also emits the ID-based entry tag', async () => {
    snapshotService.generateEntrySnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entry: { id: 'e1', slug: 'my-post' },
    })

    const result = await publicService.getCollectionEntry({
      db,
      kv,
      collectionSlug: 'posts',
      idOrSlug: 'my-post',
      locale: 'en',
      populateParam: '',
      depth: 1,
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    const tags = result.data.cache.cacheTag.split(',')
    expect(tags).toContain('collection:posts')
    expect(tags).toContain('collection:c1')
    expect(tags).toContain('entry:my-post')
    expect(tags).toContain('entry:e1')
    const storeArgs = snapshotService.storeCacheTags.mock.calls[0] as unknown[]
    expect(storeArgs[2]).toContain('entry:e1')
  })

  it('singleton miss emits ID-based collection and entry tags', async () => {
    publicRepository.findCollectionBySlug.mockResolvedValue({
      id: 'c1',
      slug: 'settings',
      singleton: true,
      searchFields: null,
    })
    publicRepository.findFirstVisibleEntryForCollection.mockResolvedValue({ id: 'e9' })
    snapshotService.generateEntrySnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'settings' },
      entry: { id: 'e9', slug: 'settings-entry' },
    })

    const result = await publicService.getSingletonEntry({
      db,
      kv,
      collectionSlug: 'settings',
      locale: 'en',
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    const tags = result.data.cache.cacheTag.split(',')
    expect(tags).toContain('collection:settings')
    expect(tags).toContain('collection:c1')
    expect(tags).toContain('entry:e9')
  })
})

describe('publicService explicit cache scoping', () => {
  it('never writes unscoped keys: missing tenantId uses the explicit global namespace', async () => {
    snapshotService.generateListSnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entries: [],
    })

    await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'posts',
      locale: 'en',
      page: 1,
      perPage: 20,
    })

    expect(kvService.getCurrentVersion).toHaveBeenCalledWith(kv, 'posts', 'en', 'global')
    const putArgs = kvService.putSnapshot.mock.calls[0] as unknown[]
    expect(putArgs[1]).toMatch(/^global:v1:snapshot:posts:en:list:/)
    const storeArgs = snapshotService.storeCacheTags.mock.calls[0] as unknown[]
    expect(storeArgs[1]).toMatch(/^global:snapshot:posts:en:list:/)
  })

  it('tenant-scoped requests keep tenant-prefixed version and tag keys', async () => {
    snapshotService.generateListSnapshot.mockResolvedValue({
      collection: { id: 'c1', slug: 'posts' },
      entries: [],
    })

    await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'posts',
      locale: 'en',
      page: 1,
      perPage: 20,
      tenantId: 't1',
    })

    expect(kvService.getCurrentVersion).toHaveBeenCalledWith(kv, 'posts', 'en', 't1')
  })
})

describe('publicService asset Vary', () => {
  const r2 = {
    get: vi.fn(async () => ({ body: 'bytes', size: 5 })),
  } as unknown as R2Bucket

  beforeEach(() => {
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: {
        key: 'assets/a1/original',
        contentType: 'image/png',
        fallbackKey: 'assets/a1/original',
        fallbackContentType: 'image/png',
      },
    })
  })

  it('raw R2 asset responses Vary on Accept and x-edgecms-raw-image', async () => {
    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: 'a1',
      variantParam: 'original',
      accept: 'image/avif,image/webp,*/*',
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('vary')).toBe('Accept, x-edgecms-raw-image')
    expect(result.data.headers.get('cache-control')).toContain('immutable')
  })

  it('CF edge transform responses Vary on Accept and x-edgecms-raw-image', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('transformed', { status: 200 }))

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: 'a1',
      variantParam: 'thumbnail',
      accept: '*/*',
      tenantId: 't1',
      transform: { width: 100 },
      requestUrl: 'http://localhost/api/public/assets/a1/thumbnail?w=100',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('vary')).toBe('Accept, x-edgecms-raw-image')
    fetchSpy.mockRestore()
  })
})