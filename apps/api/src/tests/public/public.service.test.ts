import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
} from '../../assets/file-policy'

const mockAssetsService = {
  resolvePublicVariant: mock(),
}
const mockKvService = {
  getCurrentVersion: mock(),
  getVersionedKey: mock(),
  getSnapshot: mock(),
  putSnapshot: mock(),
}
const mockSnapshotService = {
  generateListSnapshot: mock(),
  generateEntrySnapshot: mock(),
  generateCacheTags: mock(),
  storeCacheTags: mock(),
}
const mockPublicRepository = {
  findCollectionBySlug: mock(),
  findFirstVisibleEntryForCollection: mock(),
}
const mockComputeDynamicTTL = mock()

mock.module('../../assets/assets.service', () => ({
  assetsService: mockAssetsService,
  DEFAULT_ASSET_UPLOAD_MAX_BYTES: 5 * 1024 * 1024,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION: 2048,
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
}))
mock.module('../../cache/kv.service', () => ({ kvService: mockKvService }))
mock.module('../../cache/snapshot.service', () => ({ snapshotService: mockSnapshotService }))
mock.module('../../public/public.repository', () => ({ publicRepository: mockPublicRepository }))
mock.module('../../scheduling/ttl.service', () => ({ computeDynamicTTL: mockComputeDynamicTTL }))

const { publicService } = (await import(`../../public/public.service`)) as any

describe('publicService', () => {
  const db = {} as Database
  const kv = {} as KVNamespace
  const r2 = {
    get: mock(),
  } as unknown as R2Bucket

  beforeEach(() => {
    vi.clearAllMocks()
    mockKvService.getCurrentVersion.mockResolvedValue(1)
    mockKvService.getVersionedKey.mockImplementation((key: string, version: number, tenantId?: string) =>
      tenantId ? `t:${tenantId}:v${version}:${key}` : `v${version}:${key}`
    )
    mockComputeDynamicTTL.mockResolvedValue(60)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  type VariantParams = Parameters<typeof publicService.getAssetVariant>[0]
  type ListParams = Parameters<typeof publicService.getCollectionList>[0]
  type EntryParams = Parameters<typeof publicService.getCollectionEntry>[0]
  type SingletonParams = Parameters<typeof publicService.getSingletonEntry>[0]
  type VariantResult = Awaited<ReturnType<typeof publicService.getAssetVariant>>
  type SnapshotResult = Awaited<ReturnType<typeof publicService.getCollectionList>>

  const postsCollection = { id: 'c1', slug: 'posts' }
  const settingsCollection = { id: 'c1', slug: 'settings', singleton: true }

  function r2GetMock() {
    return (r2 as unknown as { get: ReturnType<typeof mock> }).get
  }

  function stubVariant(
    data: { key: string; contentType: string },
    r2Object: Record<string, unknown> = {}
  ) {
    mockAssetsService.resolvePublicVariant.mockResolvedValue({ success: true, data })
    r2GetMock().mockResolvedValue({ body: new ReadableStream(), ...r2Object })
  }

  function fetchVariant(overrides: Partial<VariantParams> = {}) {
    return publicService.getAssetVariant({
      db,
      r2,
      assetId: 'a1',
      variantParam: 'md',
      accept: null,
      ...overrides,
    })
  }

  function fetchOriginal(rangeHeader: string, overrides: Partial<VariantParams> = {}) {
    return fetchVariant({ variantParam: 'original', rangeHeader, ...overrides })
  }

  function fetchList(overrides: Partial<ListParams> = {}) {
    return publicService.getCollectionList({
      db,
      kv,
      collectionSlug: 'posts',
      locale: 'en',
      page: 1,
      perPage: 25,
      ...overrides,
    })
  }

  function fetchEntry(overrides: Partial<EntryParams> = {}) {
    return publicService.getCollectionEntry({
      db,
      kv,
      collectionSlug: 'posts',
      idOrSlug: 'e1',
      locale: 'en',
      populateParam: '',
      depth: 1,
      ...overrides,
    })
  }

  function fetchSingleton(overrides: Partial<SingletonParams> = {}) {
    return publicService.getSingletonEntry({
      db,
      kv,
      collectionSlug: 'settings',
      locale: 'en',
      ...overrides,
    })
  }

  function servedVariant(result: VariantResult): Response {
    if (!result.success) {
      throw new Error(
        `Expected a served variant, got ${result.error.status} ${result.error.message}`
      )
    }
    return result.data
  }

  function servedSnapshot(result: SnapshotResult) {
    if (!result.success) {
      throw new Error(`Expected a snapshot, got ${result.error.status} ${result.error.message}`)
    }
    return result.data
  }

  function expectRejected(
    result: VariantResult | SnapshotResult,
    status: number,
    message?: string
  ) {
    if (result.success) throw new Error(`Expected a ${status} failure, but the request succeeded`)
    expect(result.error.status).toBe(status)
    if (message !== undefined) expect(result.error.message).toBe(message)
  }

  function stubCollection(collection: Record<string, unknown> = postsCollection) {
    mockPublicRepository.findCollectionBySlug.mockResolvedValue(collection)
  }

  function stubKvHit(payload: unknown) {
    mockKvService.getSnapshot.mockImplementation((_: KVNamespace, __: string, tracker) => {
      tracker?.recordHit('kv')
      return Promise.resolve(payload)
    })
  }

  function stubListSnapshotMiss(snapshot: unknown) {
    mockKvService.getSnapshot.mockResolvedValue(null)
    stubCollection()
    mockSnapshotService.generateListSnapshot.mockResolvedValue(snapshot)
    mockSnapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'locale:en'])
  }

  function stubEntrySnapshotMiss() {
    mockKvService.getSnapshot.mockResolvedValue(null)
    stubCollection()
    mockSnapshotService.generateEntrySnapshot.mockResolvedValue({ entry: { id: 'e1' } })
    mockSnapshotService.generateCacheTags.mockReturnValue([])
  }

  function stubSingletonSnapshotMiss(
    entry: unknown,
    snapshot: unknown,
    cacheTags: string[] = []
  ) {
    mockKvService.getSnapshot.mockResolvedValue(null)
    stubCollection(settingsCollection)
    mockPublicRepository.findFirstVisibleEntryForCollection.mockResolvedValue(entry)
    mockSnapshotService.generateEntrySnapshot.mockResolvedValue(snapshot)
    mockSnapshotService.generateCacheTags.mockReturnValue(cacheTags)
  }

  function expectKvHit(result: SnapshotResult, payload: unknown, cacheTag: string) {
    const data = servedSnapshot(result)
    expect(data.payload).toEqual(payload)
    expect(data.cache.cacheTag).toBe(cacheTag)
    expect(data.cache.debugHeaders['X-Cache-Status']).toBe('HIT')
    expect(data.cache.debugHeaders['X-Cache-Source']).toBe('kv')
  }

  function expectSnapshotStored(result: SnapshotResult, payload: unknown) {
    expect(servedSnapshot(result).payload).toEqual(payload)
    expect(mockKvService.putSnapshot).toHaveBeenCalled()
    expect(mockSnapshotService.storeCacheTags).toHaveBeenCalled()
  }

  function expectEntrySnapshotArgs(populate: string[], depth: number, tenantId?: string) {
    expect(mockSnapshotService.generateEntrySnapshot).toHaveBeenCalledWith(
      db,
      'posts',
      'e1',
      'en',
      tenantId,
      { populate, depth },
      expect.objectContaining(postsCollection)
    )
  }

  function stubRangedRead(fullSize: number, rangedSize: number, httpEtag?: string) {
    const fullObject = {
      body: new ReadableStream(),
      size: fullSize,
      ...(httpEtag ? { httpEtag } : {}),
    }
    const rangedObject = { ...fullObject, range: { offset: 0, length: rangedSize } }
    const getMock = r2GetMock()
    getMock.mockImplementation(
      (key: string, opts?: { range?: { offset: number; length: number } }) =>
        Promise.resolve(opts?.range ? rangedObject : fullObject)
    )
    return getMock
  }

  function expectNotModified(response: Response) {
    expect(response.status).toBe(304)
    expect(response.headers.get('Content-Type')).toBeNull()
    expect(response.body).toBeNull()
  }

  function expectRangeNotSatisfiable(response: Response, totalSize: number) {
    expect(response.status).toBe(416)
    expect(response.headers.get('Content-Range')).toBe(`bytes */${totalSize}`)
  }

  function expectServedInFull(response: Response) {
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Range')).toBeNull()
  }

  describe('getAssetVariant', () => {
    it('returns a Response with immutable cache headers when variant is found', async () => {
      stubVariant({ key: 'assets/a1/variants/md.webp', contentType: 'image/webp' })

      const response = servedVariant(await fetchVariant({ accept: 'image/webp' }))

      expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')
      expect(response.headers.get('CDN-Cache-Control')).toBe('public, max-age=31536000')
      expect(response.headers.get('Content-Type')).toBe('image/webp')
    })

    // R40 PE-29: crop/cover without both dims is a malformed transform.
    it('rejects cover transform without height with 400', async () => {
      stubVariant({ key: 'assets/a1/variants/md.webp', contentType: 'image/webp' })

      const result = await fetchVariant({ transform: { width: 800, fit: 'cover' } })

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.status).toBe(400)
      }
    })

    it('strips format extension from variant param (e.g. md.webp -> md)', async () => {
      stubVariant({ key: 'assets/a1/variants/md.webp', contentType: 'image/webp' })

      await fetchVariant({ variantParam: 'md.webp' })

      expect(mockAssetsService.resolvePublicVariant).toHaveBeenCalledWith(
        db,
        'a1',
        'md',
        null,
        undefined
      )
    })

    it('returns 404 when variant resolution fails', async () => {
      mockAssetsService.resolvePublicVariant.mockResolvedValue({
        success: false,
        error: { message: 'Variant not found' },
      })

      expectRejected(await fetchVariant({ variantParam: 'xl' }), 404)
    })

    it('falls back to original when optimized variant object is missing', async () => {
      mockAssetsService.resolvePublicVariant.mockResolvedValueOnce({
        success: true,
        data: {
          key: 'assets/a1/variants/md.webp',
          contentType: 'image/webp',
          fallbackKey: 'assets/a1/original/logo.png',
          fallbackContentType: 'image/png',
        },
      })
      r2GetMock().mockResolvedValueOnce(null)
      r2GetMock().mockResolvedValueOnce({ body: new ReadableStream() })

      const response = servedVariant(await fetchVariant())

      expect(mockAssetsService.resolvePublicVariant).toHaveBeenCalledTimes(1)
      expect(r2GetMock()).toHaveBeenNthCalledWith(2, 'assets/a1/original/logo.png')
      expect(response.headers.get('Content-Type')).toBe('image/png')
    })

    it('passes tenantId through to resolvePublicVariant', async () => {
      mockAssetsService.resolvePublicVariant.mockResolvedValue({
        success: false,
        error: { message: 'not found' },
      })

      await fetchVariant({ tenantId: 'tenant-1' })

      expect(mockAssetsService.resolvePublicVariant).toHaveBeenCalledWith(
        db,
        'a1',
        'md',
        null,
        'tenant-1'
      )
    })

    it('emits Cache-Tag with tenant scope or global fallback on asset responses', async () => {
      stubVariant(
        { key: 'assets/a1/variants/md.webp', contentType: 'image/webp' },
        { etag: 'test-etag-1' }
      )

      const tenantResponse = servedVariant(await fetchVariant({ tenantId: 'tenant-123' }))
      expect(tenantResponse.headers.get('Cache-Tag')).toBe('t:tenant-123:a:a1')
      expect(tenantResponse.headers.get('ETag')).toBe('test-etag-1')

      const globalResponse = servedVariant(await fetchVariant())
      expect(globalResponse.headers.get('Cache-Tag')).toBe('t:global:a:a1')
    })

    it('returns HTTP 304 Not Modified when if-none-match matches etag or httpEtag', async () => {
      stubVariant(
        { key: 'assets/a1/variants/md.webp', contentType: 'image/webp' },
        { httpEtag: '"my-etag-123"' }
      )

      const response = servedVariant(
        await fetchVariant({ tenantId: 'tenant-1', ifNoneMatch: '"my-etag-123"' })
      )
      expectNotModified(response)
      expect(response.headers.get('ETag')).toBe('"my-etag-123"')
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')
      expect(response.headers.get('Cache-Tag')).toBe('t:tenant-1:a:a1')

      const weakMatchResponse = servedVariant(
        await fetchVariant({
          request: new Request('http://localhost', {
            headers: { 'if-none-match': 'W/"my-etag-123"' },
          }),
        })
      )
      expectNotModified(weakMatchResponse)
    })

    it('serves 206 Partial Content with correct byte slice for satisfiable range', async () => {
      stubVariant({ key: 'assets/a1/original/video.mp4', contentType: 'video/mp4' })
      const getMock = stubRangedRead(1000, 100, 'video-etag')

      const response = servedVariant(
        await fetchOriginal('bytes=0-99', { tenantId: 'tenant-x' })
      )

      expect(response.status).toBe(206)
      expect(response.headers.get('Content-Range')).toBe('bytes 0-99/1000')
      expect(response.headers.get('Content-Length')).toBe('100')
      expect(response.headers.get('Accept-Ranges')).toBe('bytes')
      expect(response.headers.get('Cache-Tag')).toBe('t:tenant-x:a:a1')
      expect(response.headers.get('Content-Type')).toBe('video/mp4')
      expect(getMock).toHaveBeenCalledTimes(1)
      expect(getMock).toHaveBeenCalledWith('assets/a1/original/video.mp4', {
        range: { offset: 0, length: 100 },
      })
    })

    it('returns HTTP 416 Range Not Satisfiable when range is unsatisfiable (start >= total)', async () => {
      stubVariant({ key: 'assets/a1/original/video.mp4', contentType: 'video/mp4' }, { size: 500 })

      const response = servedVariant(await fetchOriginal('bytes=600-800'))

      expectRangeNotSatisfiable(response, 500)
      expect(response.headers.get('Accept-Ranges')).toBe('bytes')
      expect(response.headers.get('Content-Type')).toBeNull()
      expect(response.body).toBeNull()
    })

    it('returns HTTP 416 Range Not Satisfiable when range end is before start', async () => {
      stubVariant({ key: 'assets/a1/original/video.mp4', contentType: 'video/mp4' }, { size: 500 })

      expectRangeNotSatisfiable(servedVariant(await fetchOriginal('bytes=300-200')), 500)
    })

    it('returns HTTP 416 on 0-byte representation when Range header is sent', async () => {
      stubVariant({ key: 'assets/a1/original/empty.txt', contentType: 'text/plain' }, { size: 0 })

      const response = servedVariant(await fetchOriginal('bytes=0-0'))

      expectRangeNotSatisfiable(response, 0)
      expect(response.headers.get('Content-Type')).toBeNull()
    })

    it('ignores unknown range unit and serves 200 OK with full representation per RFC 7233 §3.1', async () => {
      stubVariant(
        { key: 'assets/a1/original/doc.pdf', contentType: 'application/pdf' },
        { size: 1000 }
      )

      const response = servedVariant(await fetchOriginal('items=0-10'))

      expectServedInFull(response)
      expect(response.headers.get('Content-Type')).toBe('application/pdf')
    })

    it('ignores unsupported multipart byte range and serves 200 OK per RFC 7233 §3.1', async () => {
      stubVariant({ key: 'assets/a1/original/video.mp4', contentType: 'video/mp4' }, { size: 1000 })

      expectServedInFull(servedVariant(await fetchOriginal('bytes=0-10, 20-30')))
    })

    it('ignores Range and returns 200 OK when If-Range validator does not match per RFC 7233 §3.2', async () => {
      stubVariant(
        { key: 'assets/a1/original/video.mp4', contentType: 'video/mp4' },
        { size: 1000, httpEtag: '"new-etag"' }
      )

      const response = servedVariant(
        await fetchOriginal('bytes=0-99', {
          request: new Request('http://localhost', { headers: { 'if-range': '"old-etag"' } }),
        })
      )

      expectServedInFull(response)
    })

    it('serves 206 Partial Content when If-Range validator matches per RFC 7233 §3.2', async () => {
      stubVariant({ key: 'assets/a1/original/video.mp4', contentType: 'video/mp4' })
      stubRangedRead(1000, 100, '"matching-etag"')

      const response = servedVariant(
        await fetchOriginal('bytes=0-99', {
          request: new Request('http://localhost', { headers: { 'if-range': '"matching-etag"' } }),
        })
      )

      expect(response.status).toBe(206)
      expect(response.headers.get('Content-Range')).toBe('bytes 0-99/1000')
    })
  })

  describe('getCollectionList', () => {
    it('returns cached snapshot when KV hit occurs', async () => {
      const cachedData = { entries: [{ id: 'e1' }], total: 1 }
      stubKvHit(cachedData)
      stubCollection()

      const result = await fetchList()

      expectKvHit(result, cachedData, 'collection:posts,locale:en')
      expect(mockSnapshotService.generateListSnapshot).not.toHaveBeenCalled()
      expect(mockPublicRepository.findCollectionBySlug).not.toHaveBeenCalled()
      expect(mockComputeDynamicTTL).not.toHaveBeenCalled()
    })

    it('generates and stores snapshot on KV miss', async () => {
      const generatedSnapshot = { entries: [{ id: 'e1' }], total: 1 }
      stubListSnapshotMiss(generatedSnapshot)

      const result = await fetchList()

      expectSnapshotStored(result, generatedSnapshot)
      expect(mockSnapshotService.generateListSnapshot).toHaveBeenCalledWith(
        db,
        'posts',
        'en',
        undefined,
        { page: 1, perPage: 25 },
        {
          extraConditions: expect.arrayContaining([]),
          orderByClause: undefined,
        },
        expect.objectContaining(postsCollection)
      )
    })

    it('returns 400 when contains targets a non-searchable field', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      stubCollection({ ...postsCollection, searchFields: ['title'] })

      const result = await fetchList({
        filters: [{ field: 'data.body', operator: 'contains', value: 'hello' }],
      })

      expectRejected(result, 400)
      expect(mockSnapshotService.generateListSnapshot).not.toHaveBeenCalled()
    })

    it('allows contains on allowlisted search fields', async () => {
      const generatedSnapshot = { entries: [{ id: 'e1' }], total: 1 }
      mockKvService.getSnapshot.mockResolvedValue(null)
      stubCollection({ ...postsCollection, searchFields: ['title'] })
      mockSnapshotService.generateListSnapshot.mockResolvedValue(generatedSnapshot)
      mockSnapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'locale:en'])

      const result = await fetchList({
        filters: [{ field: 'data.title', operator: 'contains', value: 'hello' }],
      })

      expect(result.success).toBe(true)
      expect(mockSnapshotService.generateListSnapshot).toHaveBeenCalled()
    })

    it('returns 404 when snapshot generation returns null', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      stubCollection()
      mockSnapshotService.generateListSnapshot.mockResolvedValue(null)

      expectRejected(await fetchList({ collectionSlug: 'missing' }), 404, 'Collection not found')
    })

    it('returns 404 when collection is missing before generation', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      mockPublicRepository.findCollectionBySlug.mockResolvedValue(null)

      const result = await fetchList()

      expectRejected(result, 404)
      expect(mockSnapshotService.generateListSnapshot).not.toHaveBeenCalled()
    })

    it('includes correct locale in cache tag', async () => {
      mockKvService.getSnapshot.mockResolvedValue({ entries: [] })
      stubCollection()

      const data = servedSnapshot(await fetchList({ locale: 'fr' }))

      expect(data.cache.cacheTag).toBe('collection:posts,locale:fr')
    })

    it('keeps tenant-scoped KV keying on cache hit without repository calls', async () => {
      mockKvService.getSnapshot.mockResolvedValue({ entries: [] })

      await fetchList({ tenantId: 'tenant-1' })

      expect(mockKvService.getCurrentVersion).toHaveBeenCalledWith(
        kv,
        'posts',
        'en',
        'tenant-1'
      )
      expect(mockKvService.getVersionedKey).toHaveBeenCalledWith(
        expect.stringContaining('snapshot:posts:en:list'),
        1,
        'tenant-1'
      )
      expect(mockPublicRepository.findCollectionBySlug).not.toHaveBeenCalled()
    })

    it('does not cross-return cached list snapshots between tenants with same slug, filter, and locale', async () => {
      const snapshotsByKey = new Map<string, unknown>()
      const filters = [{ field: 'status', operator: 'eq', value: 'published' }]

      mockKvService.getSnapshot.mockImplementation((_: KVNamespace, key: string) =>
        Promise.resolve(snapshotsByKey.get(key) ?? null)
      )
      mockKvService.putSnapshot.mockImplementation(
        (_: KVNamespace, key: string, snapshot: unknown) => {
          snapshotsByKey.set(key, snapshot)
          return Promise.resolve()
        }
      )
      mockPublicRepository.findCollectionBySlug.mockImplementation(
        (_: Database, collectionSlug: string, tenantId?: string) =>
          Promise.resolve({ id: `${tenantId}-${collectionSlug}`, slug: collectionSlug })
      )
      mockSnapshotService.generateListSnapshot.mockImplementation(
        (_: Database, collectionSlug: string, locale: string, tenantId?: string) =>
          Promise.resolve({
            tenantId,
            locale,
            entries: [{ id: `${tenantId}-entry`, slug: collectionSlug }],
            total: 1,
            generatedAt: '2026-06-04T00:00:00.000Z',
          })
      )
      mockSnapshotService.generateCacheTags.mockImplementation((collectionId: string) => [
        `collection:${collectionId}`,
        'locale:en',
      ])

      const tenantAFirst = servedSnapshot(await fetchList({ filters, tenantId: 'tenant-a' }))
      const tenantBFirst = servedSnapshot(await fetchList({ filters, tenantId: 'tenant-b' }))
      const tenantASecond = servedSnapshot(await fetchList({ filters, tenantId: 'tenant-a' }))

      expect(tenantAFirst.payload).toEqual({
        tenantId: 'tenant-a',
        locale: 'en',
        entries: [{ id: 'tenant-a-entry', slug: 'posts' }],
        total: 1,
        generatedAt: '2026-06-04T00:00:00.000Z',
      })
      expect(tenantBFirst.payload).toEqual({
        tenantId: 'tenant-b',
        locale: 'en',
        entries: [{ id: 'tenant-b-entry', slug: 'posts' }],
        total: 1,
        generatedAt: '2026-06-04T00:00:00.000Z',
      })
      expect(tenantASecond.payload).toEqual(tenantAFirst.payload)
      expect(mockSnapshotService.generateListSnapshot).toHaveBeenCalledTimes(2)
      const storedKeys = Array.from(snapshotsByKey.keys()).sort()
      expect(storedKeys).toHaveLength(2)
      expect(storedKeys[0]).toMatch(/^t:tenant-a:v1:snapshot:posts:en:list:1:25:.+/)
      expect(storedKeys[1]).toMatch(/^t:tenant-b:v1:snapshot:posts:en:list:1:25:.+/)
      expect(storedKeys[0]?.replace('tenant-a', 'tenant-b')).toBe(storedKeys[1])
    })

    it('keys list snapshots by filters and sort params', async () => {
      stubListSnapshotMiss({ entries: [] })

      const result = await fetchList({
        page: 2,
        perPage: 10,
        filters: [{ field: 'status', operator: 'eq', value: 'published' }],
        sort: [{ field: 'updatedAt', direction: 'desc' }],
      })

      expect(result.success).toBe(true)
      expect(mockKvService.getVersionedKey).toHaveBeenCalledWith(
        expect.stringMatching(/^snapshot:posts:en:list:2:10:(?!none$).+/),
        1,
        undefined
      )
      expect(mockSnapshotService.generateListSnapshot).toHaveBeenCalledWith(
        db,
        'posts',
        'en',
        undefined,
        { page: 2, perPage: 10 },
        {
          extraConditions: expect.arrayContaining([expect.any(Object)]),
          orderByClause: expect.any(Object),
        },
        expect.objectContaining(postsCollection)
      )
    })

    it('resolves cache TTLs from dynamic TTL computation', async () => {
      stubListSnapshotMiss({ entries: [] })
      mockComputeDynamicTTL.mockResolvedValue(30)

      const data = servedSnapshot(await fetchList())

      expect(data.cache.browserTTL).toBeLessThanOrEqual(60)
      expect(data.cache.cdnTTL).toBeLessThanOrEqual(300)
      expect(mockComputeDynamicTTL).toHaveBeenCalled()
    })
  })

  describe('getCollectionEntry', () => {
    it('returns cached entry snapshot on KV hit', async () => {
      const cachedData = { entry: { id: 'e1', title: 'Hello' } }
      stubKvHit(cachedData)
      stubCollection()

      const result = await fetchEntry()

      expectKvHit(result, cachedData, 'collection:posts,locale:en,entry:e1')
      expect(mockPublicRepository.findCollectionBySlug).not.toHaveBeenCalled()
      expect(mockComputeDynamicTTL).not.toHaveBeenCalled()
    })

    it('passes tenantId through to all downstream calls', async () => {
      stubEntrySnapshotMiss()

      await fetchEntry({ tenantId: 'tenant-1' })

      expect(mockKvService.getCurrentVersion).toHaveBeenCalledWith(kv, 'posts', 'en', 'tenant-1')
      expect(mockPublicRepository.findCollectionBySlug).toHaveBeenCalledWith(
        db,
        'posts',
        'tenant-1'
      )
      expectEntrySnapshotArgs([], 1, 'tenant-1')
    })

    it('generates and caches snapshot on KV miss', async () => {
      const generatedSnapshot = { entry: { id: 'e1' } }
      mockKvService.getSnapshot.mockResolvedValue(null)
      stubCollection()
      mockSnapshotService.generateEntrySnapshot.mockResolvedValue(generatedSnapshot)
      mockSnapshotService.generateCacheTags.mockReturnValue(['collection:c1', 'entry:e1'])

      expectSnapshotStored(await fetchEntry(), generatedSnapshot)
    })

    it('returns 404 when entry snapshot generation returns null', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      stubCollection()
      mockSnapshotService.generateEntrySnapshot.mockResolvedValue(null)

      expectRejected(
        await fetchEntry({ idOrSlug: 'missing' }),
        404,
        'Entry not found or not published'
      )
    })

    it('clamps depth between 1 and 3', async () => {
      stubEntrySnapshotMiss()

      await fetchEntry({ populateParam: 'author', depth: 99 })

      expectEntrySnapshotArgs(['author'], 3)
    })

    it('normalizes populate param with deduplication and sorting', async () => {
      stubEntrySnapshotMiss()

      await fetchEntry({ populateParam: 'tags, author, tags' })

      expectEntrySnapshotArgs(['author', 'tags'], 1)
    })

    it('handles wildcard populate param', async () => {
      stubEntrySnapshotMiss()

      await fetchEntry({ populateParam: '*' })

      expectEntrySnapshotArgs(['*'], 1)
    })

    it('returns 404 when collection is missing before generation', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      mockPublicRepository.findCollectionBySlug.mockResolvedValue(null)

      const result = await fetchEntry()

      expectRejected(result, 404, 'Collection not found')
      expect(mockSnapshotService.generateEntrySnapshot).not.toHaveBeenCalled()
    })
  })

  describe('getSingletonEntry', () => {
    it('returns cached singleton snapshot on KV hit', async () => {
      const cachedData = { entry: { id: 'e1' } }
      stubKvHit(cachedData)
      stubCollection(settingsCollection)

      const result = await fetchSingleton()

      expectKvHit(result, cachedData, 'collection:settings,locale:en')
      expect(mockPublicRepository.findCollectionBySlug).not.toHaveBeenCalled()
      expect(mockComputeDynamicTTL).not.toHaveBeenCalled()
    })

    it('returns 404 when collection not found', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      mockPublicRepository.findCollectionBySlug.mockResolvedValue(null)

      const result = await fetchSingleton({ collectionSlug: 'missing' })

      expectRejected(result, 404, 'Collection not found')
    })

    it('returns 400 when collection is not a singleton', async () => {
      mockKvService.getSnapshot.mockResolvedValue(null)
      stubCollection({ ...postsCollection, singleton: false })

      expectRejected(
        await fetchSingleton({ collectionSlug: 'posts' }),
        400,
        'Collection is not a singleton'
      )
    })

    it('returns 404 when no published entry exists for singleton', async () => {
      stubSingletonSnapshotMiss(undefined, null)

      expectRejected(
        await fetchSingleton(),
        404,
        'No published entry found for singleton collection'
      )
    })

    it('generates and caches singleton snapshot on miss', async () => {
      const generatedSnapshot = { entry: { id: 'e1' } }
      stubSingletonSnapshotMiss(
        { id: 'e1', collectionId: 'c1' },
        generatedSnapshot,
        ['collection:c1', 'entry:e1', 'locale:en']
      )

      expectSnapshotStored(await fetchSingleton(), generatedSnapshot)
    })

    it('returns 404 when snapshot generation fails for singleton', async () => {
      stubSingletonSnapshotMiss({ id: 'e1' }, null)

      expectRejected(await fetchSingleton(), 404, 'Failed to generate snapshot')
    })

    it('passes tenantId through to all downstream calls', async () => {
      stubSingletonSnapshotMiss({ id: 'e1' }, { entry: { id: 'e1' } })

      await fetchSingleton({ tenantId: 'tenant-1' })

      expect(mockKvService.getCurrentVersion).toHaveBeenCalledWith(kv, 'settings', 'en', 'tenant-1')
      expect(mockPublicRepository.findCollectionBySlug).toHaveBeenCalledWith(
        db,
        'settings',
        'tenant-1'
      )
      expect(mockSnapshotService.generateEntrySnapshot).toHaveBeenCalledWith(
        db,
        'settings',
        'e1',
        'en',
        'tenant-1',
        undefined,
        expect.objectContaining({ id: 'c1', slug: 'settings' })
      )
    })
  })
})
