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

// PNG magic bytes: what R2 actually hands back when no transform ran.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function r2WithPng() {
  return {
    get: vi.fn(async () => ({
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(PNG_BYTES)
          controller.close()
        },
      }),
      size: PNG_BYTES.byteLength,
    })),
  } as unknown as R2Bucket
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
  snapshotService.generateCacheTags.mockImplementation(
    (collectionId: string, entryId?: string, locale?: string) => {
      const tags = [`collection:${collectionId}`]
      if (entryId) tags.push(`entry:${entryId}`)
      if (locale) tags.push(`locale:${locale}`)
      return tags
    }
  )
  assetsService.resolvePublicVariant.mockResolvedValue({
    success: true,
    data: {
      key: 'assets/a1/original/shot.png',
      contentType: 'image/png',
      fallbackKey: 'assets/a1/original/shot.png',
      fallbackContentType: 'image/png',
    },
  })
})

describe('getAssetVariant transform fallback declares the type of the bytes it returns', () => {
  it('serves the stored mime type when the edge transform request rejects', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('transform blew up'))

    const result = await publicService.getAssetVariant({
      db,
      r2: r2WithPng(),
      assetId: 'a1',
      variantParam: 'thumbnail',
      accept: 'image/webp',
      tenantId: 't1',
      transform: { width: 320, format: 'webp' },
      requestUrl: 'http://localhost/api/public/assets/a1/thumbnail?w=320&format=webp',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    // Bytes came straight from R2 (a PNG), so the declared type must be image/png.
    expect(result.data.headers.get('content-type')).toBe('image/png')
    expect(result.data.headers.get('x-image-transform')).toBe('fallback')
    fetchSpy.mockRestore()
  })

  it('never labels raw bytes image/json for a format=json request', async () => {
    const result = await publicService.getAssetVariant({
      db,
      r2: r2WithPng(),
      assetId: 'a1',
      variantParam: 'original',
      accept: 'image/*',
      tenantId: 't1',
      transform: { format: 'json' },
      requestUrl: 'http://localhost/api/public/assets/a1/original?format=json',
      isRaw: true,
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('content-type')).not.toBe('image/json')
    expect(result.data.headers.get('content-type')).toBe('image/png')
  })

  it('keeps the resolved variant type when no transform was requested', async () => {
    const result = await publicService.getAssetVariant({
      db,
      r2: r2WithPng(),
      assetId: 'a1',
      variantParam: 'md',
      accept: 'image/png',
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('content-type')).toBe('image/png')
    expect(result.data.headers.get('x-image-transform')).toBe('none')
  })

  it('prefers the type stored with the R2 object over the DB-derived variant type', async () => {
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: {
        key: 'assets/a1/variants/md.webp',
        contentType: 'image/webp',
        fallbackKey: 'assets/a1/variants/md.webp',
        fallbackContentType: 'image/webp',
      },
    })
    const r2 = {
      get: vi.fn(async () => ({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(PNG_BYTES)
            controller.close()
          },
        }),
        size: PNG_BYTES.byteLength,
        httpMetadata: { contentType: 'image/png' },
      })),
    } as unknown as R2Bucket

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: 'a1',
      variantParam: 'md',
      accept: 'image/webp',
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('content-type')).toBe('image/png')
  })

  it('relabels the range response too when bytes are served untransformed', async () => {
    const r2 = {
      get: vi.fn(async () => ({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(PNG_BYTES.slice(0, 4))
            controller.close()
          },
        }),
        size: PNG_BYTES.byteLength,
        range: { offset: 0, length: 4 },
      })),
    } as unknown as R2Bucket

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: 'a1',
      variantParam: 'md',
      accept: 'image/webp',
      tenantId: 't1',
      rangeHeader: 'bytes=0-3',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.status).toBe(206)
    expect(result.data.headers.get('content-length')).toBe('4')
    expect(new Uint8Array(await result.data.arrayBuffer())).toEqual(PNG_BYTES.slice(0, 4))
    expect(r2.get).toHaveBeenCalledTimes(1)
    expect(result.data.headers.get('content-type')).toBe('image/png')
  })
})

describe('immutable asset responses are addressable by purge tag', () => {
  it('emits an asset Cache-Tag on the raw R2 path so a delete can purge the year-cached entry', async () => {
    const result = await publicService.getAssetVariant({
      db,
      r2: r2WithPng(),
      assetId: 'a1',
      variantParam: 'md',
      accept: 'image/png',
      tenantId: 't1',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('cache-control')).toContain('immutable')
    const tags = (result.data.headers.get('cache-tag') ?? '').split(',')
    expect(tags).toContain('asset:a1')
    expect(tags).toContain('asset-variant:a1:md')
  })

  it('emits the same tag on the CF edge transform path', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('transformed', { status: 200, headers: { 'content-type': 'image/webp' } })
    )

    const result = await publicService.getAssetVariant({
      db,
      r2: r2WithPng(),
      assetId: 'a1',
      variantParam: 'thumbnail',
      accept: 'image/webp',
      tenantId: 't1',
      transform: { width: 200, format: 'webp' },
      requestUrl: 'http://localhost/api/public/assets/a1/thumbnail?w=200&format=webp',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('x-image-transform')).toBe('cf-edge')
    expect((result.data.headers.get('cache-tag') ?? '').split(',')).toContain('asset:a1')
    fetchSpy.mockRestore()
  })
})

describe('Accept negotiation is declared and never contradicts the bytes served', () => {
  // The URL is the only shared-cache key this path can rely on, so every
  // Accept-dependent response must (a) advertise the dimension in Vary and
  // (b) declare the type of the bytes it actually returns. Two clients must
  // therefore never be handed a body whose declared type belongs to the other.
  it.each([
    ['image/avif,image/webp', 'variants/a1/md.avif', 'image/avif'],
    ['image/png', 'assets/a1/original/shot.png', 'image/png'],
  ] as const)('accept %s serves %s and nothing else', async (accept, key, servedType) => {
    // No edge transform available in this runtime: the R2 bytes are what ships.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no edge transform'))
    assetsService.resolvePublicVariant.mockResolvedValue({
      success: true,
      data: {
        key,
        contentType: servedType,
        fallbackKey: key,
        fallbackContentType: servedType,
      },
    })

    const result = await publicService.getAssetVariant({
      db,
      r2: r2WithPng(),
      assetId: 'a1',
      variantParam: 'md',
      accept,
      tenantId: 't1',
      transform: { width: 100 },
      requestUrl: 'http://localhost/api/public/assets/a1/md?w=100',
    })

    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.headers.get('content-type')).toBe(servedType)
    expect(result.data.headers.get('vary')).toBe('Accept, x-edgecms-raw-image')
    fetchSpy.mockRestore()
  })
})
