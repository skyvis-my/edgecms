import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
} from '../../assets/file-policy'
import {
  createTenantApp,
  getTenantContextStub,
  hasTenantContextStub,
} from '../helpers/tenant-context-stub'

const mockDb = {} as D1Database
const mockR2 = {
  head: vi.fn(async () => null),
  get: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(async () => {}),
} as unknown as R2Bucket
// R14 P1-11: durable direct-upload intents live in KV.
const mockKvStore = new Map<string, string>()
const mockCache = {
  get: vi.fn(async (key: string) => mockKvStore.get(key) ?? null),
  put: vi.fn(async (key: string, value: string) => void mockKvStore.set(key, value)),
  delete: vi.fn(async (key: string) => void mockKvStore.delete(key)),
}
const mockLoggerError = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: mockCache as unknown as KVNamespace, MEDIA: mockR2 },
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia(),
}))
vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: hasTenantContextStub,
  getTenantContext: getTenantContextStub,
  resolveTenantBindings: () => ({ db: mockDb, kv: {} as KVNamespace, r2: mockR2 }),
  verifyTenantMembership: vi.fn(async () => 'owner'),
}))
vi.mock('@/observability/logger', () => ({
  logger: {
    error: (...args: unknown[]) => mockLoggerError(...args),
    warn: vi.fn(),
    info: vi.fn(),
  },
}))
vi.mock('../../assets/assets.service', () => ({
  DIRECT_UPLOAD_INTENT_TTL_SECONDS: 3600,
  directUploadIntentKey: (scope: string, id: string) => `direct-upload-intent:${scope}:${id}`,
  readDirectUploadIntent: async (_kv: unknown, tenantId: string | undefined, assetId: string) => {
    const raw = mockKvStore.get(`direct-upload-intent:${tenantId ?? 'global'}:${assetId}`)
    return raw ? JSON.parse(raw) : null
  },
  clearDirectUploadIntent: async (_kv: unknown, tenantId: string | undefined, assetId: string) => {
    mockKvStore.delete(`direct-upload-intent:${tenantId ?? 'global'}:${assetId}`)
  },
  DEFAULT_ASSET_UPLOAD_MAX_BYTES: 5 * 1024 * 1024,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION: 2048,
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
  assetsService: {
    upload: vi.fn(),
    list: vi.fn(),
    usage: vi.fn(),
    getById: vi.fn(),
    updateFilename: vi.fn(),
    softDelete: vi.fn(),
    deleteMany: vi.fn(),
  },
}))

import { assetsService } from '../../assets/assets.service'

const { assetsController } = (await import(`../../assets/assets.controller`)) as any

describe('assetsController', () => {
  const app = new Elysia().use(assetsController)
  const makeTenantApp = (tenantId = 't1') => createTenantApp(assetsController, tenantId)
  const mockService = assetsService as unknown as {
    upload: ReturnType<typeof vi.fn>
    list: ReturnType<typeof vi.fn>
    usage: ReturnType<typeof vi.fn>
    getById: ReturnType<typeof vi.fn>
    updateFilename: ReturnType<typeof vi.fn>
    softDelete: ReturnType<typeof vi.fn>
    deleteMany: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockKvStore.clear()
  })

  it('POST /api/admin/assets/upload stores asset metadata + variants', async () => {
    mockService.upload.mockResolvedValue({
      id: 'a1',
      blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
      variants: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }, { id: 'v4' }, { id: 'v5' }],
    })

    const payload = JSON.stringify({
      filename: 'image.jpg',
      mimeType: 'image/jpeg',
      contentBase64: btoa('hello'),
      variants: [{ variant: 'thumb', format: 'webp' }],
    })
    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // The upload gate fails closed (411) without a declared length.
          'Content-Length': String(new TextEncoder().encode(payload).byteLength),
        },
        body: payload,
      })
    )

    expect(response.status).toBe(201)
    const body = (await response.json()) as {
      success: boolean
      data: { id: string; blurhash?: string; variants: unknown[] }
    }
    expect(body.success).toBe(true)
    expect(body.data.id).toBe('a1')
    expect(body.data.blurhash).toBeTruthy()
    expect(body.data.variants.length).toBeGreaterThan(4)
  })

  it('POST /api/admin/assets/upload returns 413 when payload is too large', async () => {
    mockService.upload.mockRejectedValueOnce(
      new Error('Asset upload exceeds maximum size of 5242880 bytes')
    )

    const payload = JSON.stringify({
      filename: 'too-large.jpg',
      mimeType: 'image/jpeg',
      contentBase64: btoa('small'),
    })
    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(new TextEncoder().encode(payload).byteLength),
        },
        body: payload,
      })
    )

    expect(response.status).toBe(413)
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('PAYLOAD_TOO_LARGE')
  })

  it('POST /api/admin/assets/upload accepts multipart upload payloads', async () => {
    mockService.upload.mockResolvedValue({
      id: 'a2',
      variants: [],
    })

    const formData = new FormData()
    formData.set(
      'file',
      new File([new Uint8Array([0x01, 0x02, 0x03])], 'hero.jpg', { type: 'image/jpeg' })
    )
    formData.set('filename', 'marketing/hero.jpg')

    const formBytes = await new Response(formData).arrayBuffer()
    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/upload', {
        method: 'POST',
        headers: { 'Content-Length': String(formBytes.byteLength) },
        body: formData,
      })
    )

    expect(response.status).toBe(201)
    expect(mockService.upload).toHaveBeenCalledWith(
      mockDb,
      mockR2,
      expect.objectContaining({
        filename: 'marketing/hero.jpg',
        mimeType: 'image/jpeg',
        contentBytes: expect.any(Uint8Array),
      }),
      undefined,
      expect.objectContaining({
        DB: mockDb,
        MEDIA: mockR2,
      }),
      undefined,
      undefined,
      5 * 1024 * 1024,
      2048,
      DEFAULT_ASSET_ALLOWED_MIME_TYPES
    )
  })

  it('GET /api/admin/assets/config returns default upload cap', async () => {
    const response = await app.handle(new Request('http://localhost/api/admin/assets/config'))

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      success: boolean
      data: { maxUploadBytes: number; maxUploadDimension: number; allowedMimeTypes: string[] }
    }
    expect(body.success).toBe(true)
    expect(body.data.maxUploadBytes).toBe(5 * 1024 * 1024)
    expect(body.data.maxUploadDimension).toBe(2048)
    expect(body.data.allowedMimeTypes).toEqual(DEFAULT_ASSET_ALLOWED_MIME_TYPES)
  })

  it('POST /api/admin/assets/upload returns 415 when file type is blocked', async () => {
    mockService.upload.mockRejectedValueOnce(new Error('Asset upload type is not allowed: text/html'))

    const payload = JSON.stringify({
      filename: 'payload.html',
      mimeType: 'text/html',
      contentBase64: btoa('<script>alert(1)</script>'),
    })
    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(new TextEncoder().encode(payload).byteLength),
        },
        body: payload,
      })
    )

    expect(response.status).toBe(415)
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('UNSUPPORTED_MEDIA_TYPE')
  })

  it('POST /api/admin/assets/upload returns image processing details when codec fails', async () => {
    mockService.upload.mockRejectedValueOnce(new Error('Unsupported image format'))

    const payload = JSON.stringify({
      filename: 'broken.jpg',
      mimeType: 'image/jpeg',
      contentBase64: btoa('not-an-image'),
    })
    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(new TextEncoder().encode(payload).byteLength),
        },
        body: payload,
      })
    )

    expect(response.status).toBe(422)
    const body = (await response.json()) as {
      success: boolean
      error?: { code?: string; message?: string; details?: { reason?: string } }
    }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('IMAGE_PROCESSING_FAILED')
    expect(body.error?.message).toBe('Asset upload failed while processing the image')
    expect(body.error?.details?.reason).toBe('Unsupported image format')
    expect(mockLoggerError).toHaveBeenCalledWith(
      'asset_upload_failed',
      expect.objectContaining({
        code: 'IMAGE_PROCESSING_FAILED',
        status: 422,
        reason: 'Unsupported image format',
        filename: 'broken.jpg',
        mimeType: 'image/jpeg',
      })
    )
  })

  it('GET /api/admin/assets/usage requires tenant context and scopes to it', async () => {
    const missing = await app.handle(new Request('http://localhost/api/admin/assets/usage'))
    expect(missing.status).toBe(400)
    const missingBody = (await missing.json()) as { success: boolean; error?: { code?: string } }
    expect(missingBody.success).toBe(false)
    expect(missingBody.error?.code).toBe('TENANT_REQUIRED')

    mockService.usage.mockResolvedValue([
      { tenantId: 'tenant_1', assetCount: 3, totalBytes: 1024 },
    ])

    const response = await makeTenantApp('tenant_1').handle(
      new Request('http://localhost/api/admin/assets/usage')
    )

    expect(response.status).toBe(200)
    expect(mockService.usage).toHaveBeenCalledWith(mockDb, 'tenant_1')
    const body = (await response.json()) as {
      success: boolean
      data: Array<{ tenantId: string; assetCount: number; totalBytes: number }>
    }
    expect(body.success).toBe(true)
    expect(body.data).toEqual([{ tenantId: 'tenant_1', assetCount: 3, totalBytes: 1024 }])
  })

  it('GET /api/admin/assets and /api/admin/assets/:assetId require tenant context', async () => {
    for (const url of [
      'http://localhost/api/admin/assets',
      'http://localhost/api/admin/assets/a1',
    ]) {
      const missing = await app.handle(new Request(url))
      expect(missing.status).toBe(400)
      const missingBody = (await missing.json()) as {
        success: boolean
        error?: { code?: string }
      }
      expect(missingBody.error?.code).toBe('TENANT_REQUIRED')
    }

    mockService.list.mockResolvedValue([{ id: 'a1' }])
    mockService.getById.mockResolvedValue({ id: 'a1', variants: [] })

    const listRes = await makeTenantApp().handle(new Request('http://localhost/api/admin/assets'))
    expect(listRes.status).toBe(200)
    expect(mockService.list).toHaveBeenCalledWith(mockDb, 't1', { deletedOnly: false })

    const detailRes = await makeTenantApp('t2').handle(
      new Request('http://localhost/api/admin/assets/a1')
    )
    expect(detailRes.status).toBe(200)
    expect(mockService.getById).toHaveBeenCalledWith(mockDb, 'a1', 't2')
    const detailBody = (await detailRes.json()) as { data: { id: string } }
    expect(detailBody.data.id).toBe('a1')
  })

  it('PUT /api/admin/assets/:assetId updates filename for folder management', async () => {
    mockService.updateFilename.mockResolvedValue({
      id: 'a1',
      filename: 'campaign/spring/image.jpg',
    })

    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/a1', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: 'campaign/spring/image.jpg',
        }),
      })
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { success: boolean; data: { filename: string } }
    expect(body.success).toBe(true)
    expect(body.data.filename).toBe('campaign/spring/image.jpg')
  })

  it('POST /api/admin/assets/delete bulk deletes assets', async () => {
    const missing = await app.handle(
      new Request('http://localhost/api/admin/assets/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['a1', 'a2'] }),
      })
    )
    expect(missing.status).toBe(400)
    const missingBody = (await missing.json()) as { success: boolean; error?: { code?: string } }
    expect(missingBody.error?.code).toBe('TENANT_REQUIRED')
    expect(mockService.deleteMany).not.toHaveBeenCalled()

    mockService.deleteMany.mockResolvedValue({ deletedIds: ['a1', 'a2'] })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['a1', 'a2'] }),
      })
    )

    expect(response.status).toBe(200)
    expect(mockService.deleteMany).toHaveBeenCalledWith(
      mockDb,
      expect.anything(),
      ['a1', 'a2'],
      't1',
      expect.anything(),
      undefined
    )
    const body = (await response.json()) as { success: boolean; data: { deletedIds: string[] } }
    expect(body.success).toBe(true)
    expect(body.data.deletedIds).toEqual(['a1', 'a2'])
  })

  it('DELETE /api/admin/assets/:assetId soft deletes an asset', async () => {
    mockService.softDelete.mockResolvedValue({ deletedIds: ['a1'] })

    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/a1', {
        method: 'DELETE',
      })
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { success: boolean; data: { deletedIds: string[] } }
    expect(body.success).toBe(true)
    expect(body.data.deletedIds).toEqual(['a1'])
  })

  // R14 P1-11: bare assetId in the URL is not PUT authority.
  it('PUT /api/admin/assets/direct-upload/:assetId returns 404 without a durable intent', async () => {
    mockService.getById.mockResolvedValue(undefined)
    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/direct-upload/ast999', {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4' },
        body: new Uint8Array([1, 2, 3]),
      })
    )
    expect(response.status).toBe(404)
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.error?.code).toBe('UPLOAD_INTENT_NOT_FOUND')
    expect(mockR2.put).not.toHaveBeenCalled()
  })

  it('PUT /api/admin/assets/direct-upload/:assetId streams to R2 under a durable intent', async () => {
    mockService.getById.mockResolvedValue(undefined)
    mockKvStore.set(
      'direct-upload-intent:t1:ast123',
      JSON.stringify({
        mimeType: 'video/mp4',
        size: 1048576,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
    )
    ;(mockR2.put as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (_key: string, body: ReadableStream<Uint8Array>) => {
        const reader = body.getReader()
        for (;;) {
          const { done } = await reader.read()
          if (done) break
        }
        return { httpEtag: '"etag-123"', size: 4 }
      }
    )
    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/direct-upload/ast123', {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4' },
        body: new Uint8Array([1, 2, 3, 4]),
      })
    )
    expect(response.status).toBe(200)
    expect(mockR2.put).toHaveBeenCalledWith(
      't1/ast123/original',
      expect.anything(),
      expect.anything()
    )
  })

  it('PUT /api/admin/assets/direct-upload/:assetId returns 413 and deletes the object when bytes exceed intent size', async () => {
    mockService.getById.mockResolvedValue(undefined)
    mockKvStore.set(
      'direct-upload-intent:t1:ast123',
      JSON.stringify({
        mimeType: 'video/mp4',
        size: 2,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
    )
    ;(mockR2.put as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async (_key: string, body: ReadableStream<Uint8Array>) => {
        const reader = body.getReader()
        for (;;) {
          const { done } = await reader.read()
          if (done) break
        }
        return { httpEtag: '"etag-123"', size: 3 }
      }
    )
    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/direct-upload/ast123', {
        method: 'PUT',
        headers: { 'Content-Type': 'video/mp4' },
        body: new Uint8Array([1, 2, 3]),
      })
    )
    expect(response.status).toBe(413)
    expect(mockR2.delete).toHaveBeenCalledWith('t1/ast123/original')
  })

  it('DELETE /api/admin/assets/direct-upload/:assetId aborts the staged object and intent', async () => {
    mockService.getById.mockResolvedValue(undefined)
    mockKvStore.set(
      'direct-upload-intent:t1:ast123',
      JSON.stringify({
        mimeType: 'video/mp4',
        size: 1048576,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
    )
    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/direct-upload/ast123', { method: 'DELETE' })
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { success: boolean; data: { aborted: boolean } }
    expect(body.data.aborted).toBe(true)
    expect(mockR2.delete).toHaveBeenCalledWith('t1/ast123/original')
    expect(mockKvStore.has('direct-upload-intent:t1:ast123')).toBe(false)
  })

  it('DELETE /api/admin/assets/direct-upload/:assetId refuses to abort a live asset object', async () => {
    mockService.getById.mockResolvedValue({ id: 'ast123' })
    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/direct-upload/ast123', { method: 'DELETE' })
    )
    expect(response.status).toBe(409)
    expect(mockR2.delete).not.toHaveBeenCalled()
  })

  it('DELETE /api/admin/assets/:assetId returns 404 when asset does not exist', async () => {
    mockService.softDelete.mockResolvedValue({ deletedIds: [] })

    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/missing', {
        method: 'DELETE',
      })
    )

    expect(response.status).toBe(404)
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('NOT_FOUND')
  })

})
