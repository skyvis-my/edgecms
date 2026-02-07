import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockR2 = {
  get: vi.fn(),
} as unknown as R2Bucket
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
const collectionsRepository = {
  findBySlug: vi.fn(),
}
const entriesRepository = {
  findAll: vi.fn(),
  findVisibleByCollection: vi.fn(),
}
const computeDynamicTTL = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: mockKv, MEDIA: mockR2 },
}))
vi.mock('@/tenants/tenant-context', () => ({
  hasTenantContext: () => false,
  resolveTenantBindings: () => ({ db: mockDb, kv: mockKv, r2: mockR2 }),
}))
const assetsService = {
  resolvePublicVariant: vi.fn(),
}
vi.mock('@/assets/assets.service', () => ({ assetsService }))
vi.mock('@/cache/kv.service', () => ({ kvService }))
vi.mock('@/cache/snapshot.service', () => ({ snapshotService }))
vi.mock('@/collections/collections.repository', () => ({ collectionsRepository }))
vi.mock('@/entries/entries.repository', () => ({ entriesRepository }))
vi.mock('@/scheduling/ttl.service', () => ({ computeDynamicTTL }))

const { publicController } = await import(`../../public/public.controller?bypass=${Date.now()}`)

describe('publicController', () => {
  const app = new Elysia().use(publicController)

  beforeEach(() => {
    vi.clearAllMocks()
    kvService.getCurrentVersion.mockResolvedValue(1)
    kvService.getVersionedKey.mockImplementation((key: string) => `v1:${key}`)
    computeDynamicTTL.mockResolvedValue(60)
    collectionsRepository.findBySlug.mockResolvedValue({
      id: 'c1',
      slug: 'posts',
      singleton: false,
    })
    snapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'locale:en'])
  })

  it('GET /:collection returns cached list snapshot and sets cache headers', async () => {
    kvService.getSnapshot.mockResolvedValueOnce({ data: { entries: [] } })

    const response = await app.handle(new Request('http://localhost/api/public/posts?locale=en'))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('max-age=')
    expect(response.headers.get('cdn-cache-control')).toContain('max-age=')
    expect(response.headers.get('cache-tag')).toContain('collection:posts')
  })

  it('GET /:collection returns 404 when list snapshot cannot be generated', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/missing'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Collection not found' })
  })

  it('GET /:collection returns 404 when collection lookup fails after generation', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateListSnapshot.mockResolvedValueOnce({ data: { entries: [] } })
    collectionsRepository.findBySlug.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/posts'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Collection not found' })
  })

  it('GET /:collection/:idOrSlug handles snapshot miss, depth clamp, and cache store', async () => {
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
      undefined
    )
    expect(kvService.putSnapshot).toHaveBeenCalled()
    expect(snapshotService.storeCacheTags).toHaveBeenCalled()
  })

  it('GET /:collection handles list snapshot miss by storing snapshot and tags', async () => {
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

  it('GET /:collection passes page and perPage to list snapshot generation', async () => {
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
      undefined,
      { page: 2, perPage: 1 }
    )
    expect(body.entries).toEqual([{ id: 'e3' }])
  })

  it('GET /:collection/:idOrSlug returns 404 when entry snapshot generation fails', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/posts/missing'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Entry not found or not published' })
  })

  it('GET /:collection/:idOrSlug returns 404 when collection lookup fails after entry generation', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })
    collectionsRepository.findBySlug.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/posts/entry-1'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Collection not found' })
  })

  it('GET /singleton/:collection validates singleton preconditions', async () => {
    kvService.getSnapshot.mockResolvedValue(null)

    collectionsRepository.findBySlug.mockResolvedValueOnce(null)
    const missingCollection = await app.handle(
      new Request('http://localhost/api/public/singleton/posts')
    )
    expect(missingCollection.status).toBe(404)

    collectionsRepository.findBySlug.mockResolvedValueOnce({
      id: 'c1',
      slug: 'posts',
      singleton: false,
    })
    const notSingleton = await app.handle(
      new Request('http://localhost/api/public/singleton/posts')
    )
    expect(notSingleton.status).toBe(400)

    collectionsRepository.findBySlug.mockResolvedValueOnce({
      id: 'c1',
      slug: 'posts',
      singleton: true,
    })
    entriesRepository.findVisibleByCollection.mockResolvedValueOnce({ rows: [] })
    const noPublished = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(noPublished.status).toBe(404)
  })

  it('GET /singleton/:collection stores generated snapshot on miss', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    collectionsRepository.findBySlug.mockResolvedValue({ id: 'c1', slug: 'posts', singleton: true })
    entriesRepository.findVisibleByCollection.mockResolvedValueOnce({
      rows: [{ id: 'e1', collectionId: 'c1', slug: 'hello', status: 'published' }],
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

  it('GET /singleton/:collection uses visibility query for prefetch without explicit status filter', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    collectionsRepository.findBySlug.mockResolvedValue({ id: 'c1', slug: 'posts', singleton: true })
    entriesRepository.findVisibleByCollection.mockResolvedValueOnce({
      rows: [{ id: 'e1', collectionId: 'c1', slug: 'hello', status: 'scheduled' }],
    })
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce({
      data: { collection: { id: 'c1' } },
      entry: { id: 'e1' },
      locale: 'en',
      generatedAt: new Date().toISOString(),
    })

    const response = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(response.status).toBe(200)
    const calls = entriesRepository.findVisibleByCollection.mock.calls
    const lastCallArgs = calls[calls.length - 1]
    expect(lastCallArgs?.[0]).toBe(mockDb)
    expect(lastCallArgs?.[1]).toEqual(
      expect.objectContaining({
        collectionId: 'c1',
        page: 1,
        perPage: 1,
      })
    )
    expect((lastCallArgs?.[1] as { status?: string } | undefined)?.status).toBeUndefined()
  })

  it('GET /singleton/:collection returns 404 when entry snapshot cannot be generated', async () => {
    kvService.getSnapshot.mockResolvedValueOnce(null)
    collectionsRepository.findBySlug.mockResolvedValue({ id: 'c1', slug: 'posts', singleton: true })
    entriesRepository.findVisibleByCollection.mockResolvedValueOnce({
      rows: [{ id: 'e1', collectionId: 'c1', slug: 'hello', status: 'published' }],
    })
    snapshotService.generateEntrySnapshot.mockResolvedValueOnce(null)

    const response = await app.handle(new Request('http://localhost/api/public/singleton/posts'))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Failed to generate snapshot' })
  })

  it('GET /assets/:id/:variant.:format negotiates and serves immutable cached variant', async () => {
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: { key: 'variants/a1/md.avif', contentType: 'image/avif' },
    })
    mockR2.get = vi.fn().mockResolvedValue({
      body: new ReadableStream(),
    } as unknown as R2ObjectBody)

    const response = await app.handle(
      new Request('http://localhost/api/public/assets/a1/md.webp', {
        headers: { accept: 'image/avif,image/webp' },
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('immutable')
    expect(response.headers.get('content-type')).toContain('image/avif')
  })
})
