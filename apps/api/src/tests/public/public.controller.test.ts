import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
} from '@/assets/file-policy'
import { applyPublicAssetFormatAliases } from '@/public/public-assets-path-normalizer'
// Resolved at module-evaluation time, which precedes the non-hoisted `vi.mock`
// call below, so this binds the REAL constant. The public controller imports
// relations.resolver, which needs this named export; omitting it from the
// factory makes the whole file fail to load with a SyntaxError, not a red test.
import { ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockR2 = {
  get: vi.fn(),
} as unknown as R2Bucket
const kvService = {
  getCurrentVersion: vi.fn(),
  incrementVersion: vi.fn(),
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
const collectionsRepository = {
  findAll: vi.fn(),
  findBySlug: vi.fn(),
}
const entriesRepository = {
  findAll: vi.fn(),
  findVisibleByCollection: vi.fn(),
}
const publicRepository = {
  findCollectionBySlug: vi.fn(),
  findFirstVisibleEntryForCollection: vi.fn(),
}
const computeDynamicTTL = vi.fn()

// Mutable worker env: preview-token mint requires a configured secret
// (literal fallbacks were removed; missing secret must surface as 500).
const mockWorkerEnv: Record<string, unknown> = {
  DB: mockDb,
  CACHE: mockKv,
  MEDIA: mockR2,
  PREVIEW_SECRET: 'test-preview-secret',
}
// Mutable auth state: minting preview tokens requires editor/admin role.
let authState: {
  user: { id: string; role?: string; email?: string }
  session: { role?: string }
} | null = { user: { id: 'u1', role: 'editor' }, session: {} }

vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive({ status }: { status: (code: number) => unknown }) {
        if (!authState) return status(401) as never
        return authState
      },
    },
  }),
}))
vi.mock('@/tenants/tenant-context', () => ({
  // Preview-token tests mint as tenant editors; the tenant-bound mint gate
  // resolves membership through this stub (global-role viewer case uses the
  // unmounted `app`, so it still denies on the global role).
  resolveRequestMembershipRole: async () => 'editor',
  hasTenantContext: (ctx: unknown) =>
    typeof ctx === 'object' &&
    ctx !== null &&
    'tenant' in ctx &&
    typeof (ctx as { tenant: unknown }).tenant === 'object' &&
    (ctx as { tenant: unknown }).tenant !== null &&
    'tenant' in ((ctx as { tenant: unknown }).tenant as object) &&
    'resources' in ((ctx as { tenant: unknown }).tenant as object),
  getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
  resolveTenantBindings: () => ({ db: mockDb, kv: mockKv, r2: mockR2 }),
  verifyTenantMembership: vi.fn(async () => 'owner'),
}))
const assetsService = {
  getPublicVariant: vi.fn(),
  resolvePublicVariant: vi.fn(),
}
vi.mock('@/assets/assets.service', () => ({
  assetsService,
  DEFAULT_ASSET_UPLOAD_MAX_BYTES: 5 * 1024 * 1024,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION: 2048,
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
}))
vi.mock('@/cache/kv.service', () => ({ kvService }))
vi.mock('@/cache/snapshot.service', () => ({ snapshotService }))
vi.mock('@/collections/collections.repository', () => ({ collectionsRepository }))
vi.mock('@/entries/entries.repository', () => ({ entriesRepository, ENTRY_BATCH_MAX_IDS }))
vi.mock('@/public/public.repository', () => ({ publicRepository }))
vi.mock('@/scheduling/ttl.service', () => ({ computeDynamicTTL }))

const { publicController } = await import(`../../public/public.controller`)

describe('publicController', () => {
  const app = applyPublicAssetFormatAliases(new Elysia().use(publicController))

  beforeEach(() => {
    vi.clearAllMocks()
    authState = { user: { id: 'u1', role: 'editor' }, session: {} }
    mockWorkerEnv.PREVIEW_SECRET = 'test-preview-secret'
    kvService.getCurrentVersion.mockResolvedValue(1)
    kvService.getVersionedKey.mockImplementation((key: string) => `v1:${key}`)
    computeDynamicTTL.mockResolvedValue(60)
    collectionsRepository.findBySlug.mockResolvedValue({
      id: 'c1',
      slug: 'posts',
      singleton: false,
    })
    collectionsRepository.findAll.mockResolvedValue([])
    publicRepository.findCollectionBySlug.mockResolvedValue({
      id: 'c1',
      slug: 'posts',
      singleton: false,
    })
    snapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'locale:en'])
  })

  it('GET /:collectionSlug returns cached list snapshot and sets cache headers', async () => {
    kvService.getSnapshot.mockResolvedValueOnce({ data: { entries: [] } })

    const response = await app.handle(new Request('http://localhost/api/public/posts?locale=en'))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('max-age=')
    expect(response.headers.get('cache-control')).toContain('stale-while-revalidate=')
    expect(response.headers.get('cache-control')).toContain('stale-if-error=')
    expect(response.headers.get('cdn-cache-control')).toContain('max-age=')
    expect(response.headers.get('cdn-cache-control')).toContain('stale-while-revalidate=')
    expect(response.headers.get('cdn-cache-control')).toContain('stale-if-error=')
    expect(response.headers.get('cache-tag')).toContain('collection:posts')
    expect(response.headers.get('x-edgecms-cache')).toBe('hit')
  })

  it('GET /:collectionSlug keys cached list snapshots by locale', async () => {
    kvService.getSnapshot.mockResolvedValueOnce({ entries: [{ id: 'ms-entry' }] })

    const response = await app.handle(new Request('http://localhost/api/public/posts?locale=ms'))

    expect(response.status).toBe(200)
    // Unscoped public requests use the explicit 'global' cache namespace.
    expect(kvService.getCurrentVersion).toHaveBeenCalledWith(mockKv, 'posts', 'ms', 'global')
    expect(kvService.getVersionedKey).toHaveBeenCalledWith(
      expect.stringContaining('snapshot:posts:ms:list'),
      1,
      'global'
    )
    expect(response.headers.get('cache-tag')).toBe('collection:posts,locale:ms')
    expect(response.headers.get('x-edgecms-cache')).toBe('hit')
    // Cache hits must not pay a D1 collection read (preload is miss-path only).
    expect(publicRepository.findCollectionBySlug).not.toHaveBeenCalled()
    expect(collectionsRepository.findBySlug).not.toHaveBeenCalled()
  })

  it('GET /:collectionSlug returns stable error shape and no-store for invalid filters', async () => {
    const response = await app.handle(new Request('http://localhost/api/public/posts?filter[id]=e1'))

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('cdn-cache-control')).toBe('no-store')
    expect(response.headers.get('x-edgecms-cache')).toBe('miss')
    expect(await response.json()).toEqual({
      error: 'Invalid filter parameters',
      details: [
        'Field "id" is not filterable. Allowed top-level fields: slug, createdAt, updatedAt, status. Use data.fieldName for custom fields.',
      ],
    })
    expect(kvService.getSnapshot).not.toHaveBeenCalled()
  })

  it('GET /:collectionSlug rejects draft status filters before public snapshot lookup', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/public/posts?filter[status]=draft')
    )

    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('cdn-cache-control')).toBe('no-store')
    expect(response.headers.get('x-edgecms-cache')).toBe('miss')
    expect(await response.json()).toEqual({
      error: 'Invalid filter parameters',
      details: ['Public status filters only support published content.'],
    })
    expect(kvService.getSnapshot).not.toHaveBeenCalled()
  })

  it('GET /:collectionSlug returns 404 when list snapshot cannot be generated', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/missing'))
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('cdn-cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ error: 'Collection not found' })
  })

  it('GET /:collectionSlug returns 404 when collection lookup fails after generation', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce(null)
    collectionsRepository.findBySlug.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/posts'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Collection not found' })
  })

  it('GET /:collectionSlug/:entryIdOrSlug handles snapshot miss, depth clamp, and cache store', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/entry-1?populate=author&depth=99')
    )
    expect(response.status).toBe(200)
    expect(kvService.getVersionedKey).toHaveBeenCalledWith(
      expect.stringContaining(':entry:entry-1:author:3'),
      1,
      'global'
    )
    expect(snapshotService.generateEntrySnapshot).toHaveBeenCalledWith(
      mockDb,
      'posts',
      'entry-1',
      'en',
      'global',
      {
        populate: ['author'],
        depth: 3,
      },
      expect.objectContaining({ id: 'c1', slug: 'posts' })
    )
    expect(kvService.putSnapshot).toHaveBeenCalled()
    // Tags are stored against the tenant-scoped BASE key (no version prefix).
    expect(snapshotService.storeCacheTags).toHaveBeenCalledWith(
      mockDb,
      'global:snapshot:posts:en:entry:entry-1:author:3',
      expect.any(Array)
    )
  })

  it('GET /:collectionSlug/:entryIdOrSlug passes tenant and locale into public cache proof', async () => {
    const tenantApp = applyPublicAssetFormatAliases(
      new Elysia()
        .derive(() => ({
          tenant: {
            tenant: { id: 'tenant-a', slug: 'acme' },
            resources: {},
          },
        }))
        .use(publicController)
    )
    publicRepository.findCollectionBySlug.mockResolvedValue({
      id: 'c1',
      slug: 'posts',
      singleton: false,
      defaultLocale: 'en',
      supportedLocales: ['en', 'fr'],
    })
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'fr',
      generatedAt: new Date().toISOString(),
    })
    // Dual-tag contract: ID-based tags from the collection/entry are merged
    // into the slug-based response tag.
    snapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'entry:e1', 'locale:fr'])

    const response = await tenantApp.handle(
      new Request('http://localhost/api/public/posts/entry-1?locale=fr')
    )

    expect(response.status).toBe(200)
    expect(kvService.getCurrentVersion).toHaveBeenCalledWith(mockKv, 'posts', 'fr', 'tenant-a')
    expect(kvService.getVersionedKey).toHaveBeenCalledWith(
      expect.stringContaining('snapshot:posts:fr:entry:entry-1:none:1'),
      1,
      'tenant-a'
    )
    expect(snapshotService.generateEntrySnapshot).toHaveBeenCalledWith(
      mockDb,
      'posts',
      'entry-1',
      'fr',
      'tenant-a',
      {
        populate: [],
        depth: 1,
      },
      expect.objectContaining({ id: 'c1', slug: 'posts' })
    )
    expect(snapshotService.generateCacheTags).toHaveBeenCalledWith('c1', 'e1', 'fr')
    expect(snapshotService.storeCacheTags).toHaveBeenCalledWith(
      mockDb,
      'tenant-a:snapshot:posts:fr:entry:entry-1:none:1',
      ['collection:c1', 'entry:e1', 'locale:fr']
    )
    expect(response.headers.get('cache-tag')).toBe(
      'collection:posts,locale:fr,entry:entry-1,collection:c1,entry:e1'
    )
  })

  it('GET /:collectionSlug handles list snapshot miss by storing snapshot and tags', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce({
      data: { entries: [] },
      collection: { id: 'c1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })
    collectionsRepository.findBySlug.mockResolvedValue({
      id: 'c1',
      slug: 'posts',
      singleton: false,
    })

    const response = await app.handle(new Request('http://localhost/api/public/posts'))
    expect(response.status).toBe(200)
    expect(kvService.putSnapshot).toHaveBeenCalled()
    expect(snapshotService.generateCacheTags).toHaveBeenCalledWith('c1', undefined, 'en')
    expect(snapshotService.storeCacheTags).toHaveBeenCalled()
  })

  it('GET /:collectionSlug passes page and perPage to list snapshot generation', async () => {
    kvService.getSnapshot.mockResolvedValue(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce({
      collection: { id: 'c1', name: 'Posts', slug: 'posts' },
      locale: 'en',
      entries: [{ id: 'e3' }],
      generatedAt: new Date().toISOString(),
      total: 1,
    })

    const response = await app.handle(
      new Request('http://localhost/api/public/posts?page=2&perPage=1')
    )
    const body = (await response.json()) as { entries: Array<{ id: string }> }

    expect(response.status).toBe(200)
    expect(snapshotService.generateListSnapshot).toHaveBeenCalledWith(
      mockDb,
      'posts',
      'en',
      'global',
      { page: 2, perPage: 1 },
      { extraConditions: [], orderByClause: undefined },
      expect.objectContaining({ id: 'c1', slug: 'posts' })
    )
    expect(body.entries).toEqual([{ id: 'e3' }])
  })

  it('GET /:collectionSlug passes raw filter query params through route schema', async () => {
    kvService.getSnapshot.mockResolvedValue(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce({
      collection: { id: 'c1', name: 'Posts', slug: 'posts' },
      locale: 'en',
      entries: [{ id: 'e3' }],
      generatedAt: new Date().toISOString(),
      total: 1,
    })

    const response = await app.handle(
      new Request(
        'http://localhost/api/public/posts?filter[status]=published&sort=-updatedAt&page=2&perPage=1'
      )
    )

    expect(response.status).toBe(200)
    expect(snapshotService.generateListSnapshot).toHaveBeenCalledWith(
      mockDb,
      'posts',
      'en',
      'global',
      { page: 2, perPage: 1 },
      {
        extraConditions: expect.arrayContaining([expect.any(Object)]),
        orderByClause: expect.any(Object),
      },
      expect.objectContaining({ id: 'c1', slug: 'posts' })
    )
  })

  it('GET /:collectionSlug/:entryIdOrSlug returns 404 when entry snapshot generation fails', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/posts/missing'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Entry not found or not published' })
  })

  it('GET /:collectionSlug/:entryIdOrSlug returns 404 when collection lookup fails after entry generation', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/posts/entry-1'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Entry not found or not published' })
  })

  it('GET /singleton/:collectionSlug validates singleton preconditions', async () => {
    // Test 1: Missing collection
    kvService.getSnapshot.mockResolvedValue(null)
    publicRepository.findCollectionBySlug.mockResolvedValueOnce(null)
    const missingCollection = await app.handle(
      new Request('http://localhost/api/public/singleton/posts')
    )
    expect(missingCollection.status).toBe(404)

    // Test 2: Not a singleton - the singleton endpoint returns 400
    kvService.getSnapshot.mockResolvedValue(null)
    publicRepository.findCollectionBySlug.mockResolvedValueOnce({
      id: 'c1',
      slug: 'posts',
      singleton: false,
    })
    const notSingleton = await app.handle(
      new Request('http://localhost/api/public/singleton/posts')
    )
    expect(notSingleton.status).toBe(400)

    // Test 3: No published entry
    kvService.getSnapshot.mockResolvedValue(null)
    publicRepository.findCollectionBySlug.mockResolvedValueOnce({
      id: 'c1',
      slug: 'posts',
      singleton: true,
    })
    publicRepository.findFirstVisibleEntryForCollection.mockResolvedValueOnce(undefined)
    const noPublished = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(noPublished.status).toBe(404)
  })

  it('GET /singleton/:collectionSlug stores generated snapshot on miss', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    publicRepository.findCollectionBySlug.mockResolvedValue({ id: 'c1', slug: 'posts', singleton: true })
    publicRepository.findFirstVisibleEntryForCollection.mockResolvedValueOnce({
      id: 'e1', collectionId: 'c1', slug: 'hello', status: 'published',
    })
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })

    const response = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(response.status).toBe(200)
    expect(kvService.putSnapshot).toHaveBeenCalled()
    expect(snapshotService.storeCacheTags).toHaveBeenCalled()
  })

  it('serves singleton via /api/public/:singleton slug alias', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null) // list miss
    snapshotService.generateListSnapshot.mockResolvedValueOnce(null)
    collectionsRepository.findBySlug.mockResolvedValue({ id: 'c1', slug: 'site-settings', singleton: true })
    publicRepository.findCollectionBySlug.mockResolvedValue({ id: 'c1', slug: 'site-settings', singleton: true })
    publicRepository.findFirstVisibleEntryForCollection.mockResolvedValueOnce({
      id: 'e1', collectionId: 'c1', slug: 'site-settings', status: 'published',
    })
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })

    const response = await app.handle(new Request('http://localhost/api/public/site-settings'))
    expect(response.status).toBe(200)
  })

  it('GET /singleton/:collectionSlug uses visibility query for prefetch without explicit status filter', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    publicRepository.findCollectionBySlug.mockResolvedValue({ id: 'c1', slug: 'posts', singleton: true })
    publicRepository.findFirstVisibleEntryForCollection.mockResolvedValueOnce({
      id: 'e1', collectionId: 'c1', slug: 'hello', status: 'scheduled',
    })
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })

    const response = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(response.status).toBe(200)
    // Verify the singleton endpoint uses findFirstVisibleEntryForCollection for prefetch
    expect(publicRepository.findFirstVisibleEntryForCollection).toHaveBeenCalledWith(mockDb, 'c1')
  })

  it('GET /singleton/:collectionSlug returns 404 when entry snapshot cannot be generated', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    publicRepository.findCollectionBySlug.mockResolvedValue({ id: 'c1', slug: 'posts', singleton: true })
    publicRepository.findFirstVisibleEntryForCollection.mockResolvedValueOnce({
      id: 'e1', collectionId: 'c1', slug: 'hello', status: 'published',
    })
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Failed to generate snapshot' })
  })

  it('GET /assets/:assetId/:variant.:format serves explicit format when present', async () => {
    assetsService.getPublicVariant.mockResolvedValue({
      object: {
        body: new ReadableStream(),
        httpMetadata: { contentType: 'image/webp' },
      },
    })

    const response = await app.handle(
      new Request('http://localhost/api/public/assets/a1/md.webp', {
        headers: { accept: 'image/avif,image/webp' },
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('immutable')
    expect(response.headers.get('cdn-cache-control')).toContain('max-age=31536000')
    expect(response.headers.get('content-type')).toBe('image/webp')
    expect(response.headers.get('x-edgecms-cache')).toBe('hit')
  })

  it('GET /assets/:assetId/:variant.:format falls back to original when explicit variant is missing', async () => {
    assetsService.getPublicVariant.mockResolvedValue(null)
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: { key: 'assets/a1/original/ar-logo.png', contentType: 'image/png' },
    })
    mockR2.get = vi.fn().mockResolvedValue({
      body: new ReadableStream(),
    } as unknown as R2ObjectBody)

    const response = await app.handle(
      new Request('http://localhost/api/public/assets/a1/medium.webp', {
        headers: { accept: 'image/avif,image/webp' },
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('image/png')
    expect(assetsService.resolvePublicVariant).toHaveBeenCalledWith(
      mockDb,
      'a1',
      'medium',
      'image/avif,image/webp',
      'global'
    )
    expect(mockR2.get).toHaveBeenCalledWith('assets/a1/original/ar-logo.png')
  })

  it('GET /assets/:assetId/:variant negotiates and serves best Accept match', async () => {
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: { key: 'variants/a1/md.avif', contentType: 'image/avif' },
    })
    mockR2.get = vi.fn().mockResolvedValue({
      body: new ReadableStream(),
    } as unknown as R2ObjectBody)

    const response = await app.handle(
      new Request('http://localhost/api/public/assets/a1/md', {
        headers: { accept: 'image/avif,image/webp' },
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('max-age=31536000')
    expect(response.headers.get('cache-control')).toContain('immutable')
    expect(response.headers.get('cdn-cache-control')).toBe('public, max-age=31536000')
    expect(response.headers.get('content-type')).toContain('image/avif')
    expect(response.headers.get('x-edgecms-cache')).toBe('hit')
  })

  it('GET /assets/:assetId serves original asset and passes image transform query params', async () => {
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: { key: 'original/photo.jpg', contentType: 'image/jpeg' },
    })
    mockR2.get = vi.fn().mockResolvedValue({
      body: new ReadableStream(),
    } as unknown as R2ObjectBody)

    const response = await app.handle(
      new Request('http://localhost/api/public/assets/photo-1?w=800&h=600&fit=cover&format=webp')
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('max-age=31536000')
    // The mock resolves to the ORIGINAL jpeg (`contentType: 'image/jpeg'`, and the
    // route reports `x-image-transform: fallback`), so asserting `image/webp` here
    // pinned the defect: declaring a media type the served bytes are not, on a
    // response cached for a year. The declared type must follow the bytes.
    expect(response.headers.get('content-type')).toContain('image/jpeg')
    expect(response.headers.get('x-image-transform')).toBe('fallback')
    const transformParams = JSON.parse(response.headers.get('x-image-transform-params') ?? '{}')
    // w/h snap UP to canonical sizes {150,320,480,768,1024,1536,2048} so unique
    // billed edge transforms stay bounded (800→1024, 600→768).
    expect(transformParams).toMatchObject({
      width: 1024,
      height: 768,
      fit: 'cover',
      format: 'webp',
    })
  })

  it('POST /preview-token generates ephemeral preview token', async () => {
    // Mint requires auth + editor/admin role and tenant context; the secret
    // comes from worker env (no literal fallback).
    const previewApp = applyPublicAssetFormatAliases(
      new Elysia()
        .derive(() => ({
          tenant: {
            tenant: { id: 'tenant-acme', slug: 'acme-corp' },
            resources: {},
          },
        }))
        .use(publicController)
    )
    const response = await previewApp.handle(
      new Request('http://localhost/api/public/preview-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantSlug: 'acme-corp',
          entrySlug: 'launch-announcement',
          collectionSlug: 'posts',
          ttlSeconds: 1800,
        }),
      })
    )

    expect(response.status).toBe(200)
    const json = (await response.json()) as { token: string; tenantSlug: string; exp: number }
    expect(json.token).toBeDefined()
    expect(json.tenantSlug).toBe('acme-corp')
    expect(json.exp).toBeGreaterThan(Math.floor(Date.now() / 1000))

    // Verify consumption stays PUBLIC: no auth and no tenant context on `app`.
    const verifyResponse = await app.handle(
      new Request('http://localhost/api/public/preview-token/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Ticket 48: body schema is closed; tenantSlug is mount-derived only.
        body: JSON.stringify({
          token: json.token,
        }),
      })
    )

    expect(verifyResponse.status).toBe(200)
    const verifyJson = (await verifyResponse.json()) as { valid: boolean; payload: { tenantSlug: string } }
    expect(verifyJson.valid).toBe(true)
    expect(verifyJson.payload.tenantSlug).toBe('acme-corp')
  })

  it('POST /preview-token rejects unauthenticated requests with 401', async () => {
    authState = null
    const response = await app.handle(
      new Request('http://localhost/api/public/preview-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entrySlug: 'launch-announcement' }),
      })
    )
    expect(response.status).toBe(401)
  })

  it('POST /preview-token rejects viewer role with 403', async () => {
    authState = { user: { id: 'u1', role: 'viewer' }, session: {} }
    const response = await app.handle(
      new Request('http://localhost/api/public/preview-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entrySlug: 'launch-announcement' }),
      })
    )
    expect(response.status).toBe(403)
  })

  it('POST /preview-token rejects cross-tenant body slug for non-super-admin with 403', async () => {
    const previewApp = applyPublicAssetFormatAliases(
      new Elysia()
        .derive(() => ({
          tenant: {
            tenant: { id: 'tenant-acme', slug: 'acme-corp' },
            resources: {},
          },
        }))
        .use(publicController)
    )
    const response = await previewApp.handle(
      new Request('http://localhost/api/public/preview-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenantSlug: 'other-tenant', entrySlug: 'x' }),
      })
    )
    expect(response.status).toBe(403)
  })

  it('POST /preview-token returns 500 when no secret is configured (no literal fallback)', async () => {
    delete mockWorkerEnv.PREVIEW_SECRET
    const previewApp = applyPublicAssetFormatAliases(
      new Elysia()
        .derive(() => ({
          tenant: {
            tenant: { id: 'tenant-acme', slug: 'acme-corp' },
            resources: {},
          },
        }))
        .use(publicController)
    )
    const response = await previewApp.handle(
      new Request('http://localhost/api/public/preview-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entrySlug: 'launch-announcement' }),
      })
    )
    expect(response.status).toBe(500)
    const json = (await response.json()) as { error: string }
    expect(json.error).toContain('secret is not configured')
  })
})
