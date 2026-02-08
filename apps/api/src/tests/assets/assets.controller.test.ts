import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockR2 = {
  get: vi.fn(),
  put: vi.fn(),
} as unknown as R2Bucket

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: {} as KVNamespace, MEDIA: mockR2 },
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia(),
}))
vi.mock('@/tenants/tenant-context', () => ({
  hasTenantContext: () => false,
  resolveTenantBindings: () => ({ db: mockDb, kv: {} as KVNamespace, r2: mockR2 }),
}))
vi.mock('../../assets/assets.service', () => ({
  assetsService: {
    upload: vi.fn(),
    list: vi.fn(),
    getById: vi.fn(),
    getPublicVariant: vi.fn(),
    updateFilename: vi.fn(),
    deleteMany: vi.fn(),
  },
}))

import { assetsService } from '../../assets/assets.service'

const { assetsController } = await import(`../../assets/assets.controller?bypass=${Date.now()}`)

describe('assetsController', () => {
  const app = new Elysia().use(assetsController)
  const mockService = assetsService as unknown as {
    upload: ReturnType<typeof vi.fn>
    list: ReturnType<typeof vi.fn>
    getById: ReturnType<typeof vi.fn>
    getPublicVariant: ReturnType<typeof vi.fn>
    updateFilename: ReturnType<typeof vi.fn>
    deleteMany: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('POST /api/admin/assets/upload stores asset metadata + variants', async () => {
    mockService.upload.mockResolvedValue({ id: 'a1', variants: [{ id: 'v1' }] })

    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: 'image.jpg',
          mimeType: 'image/jpeg',
          contentBase64: btoa('hello'),
          variants: [{ variant: 'thumb', format: 'webp' }],
        }),
      })
    )

    expect(response.status).toBe(201)
    const body = (await response.json()) as { success: boolean; data: { id: string } }
    expect(body.success).toBe(true)
    expect(body.data.id).toBe('a1')
  })

  it('GET /api/admin/assets and /api/admin/assets/:id return expected metadata', async () => {
    mockService.list.mockResolvedValue([{ id: 'a1' }])
    mockService.getById.mockResolvedValue({ id: 'a1', variants: [] })

    const listRes = await app.handle(new Request('http://localhost/api/admin/assets'))
    expect(listRes.status).toBe(200)

    const detailRes = await app.handle(new Request('http://localhost/api/admin/assets/a1'))
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as { data: { id: string } }
    expect(detailBody.data.id).toBe('a1')
  })

  it('PUT /api/admin/assets/:id updates filename for folder management', async () => {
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
    mockService.deleteMany.mockResolvedValue({ deletedIds: ['a1', 'a2'] })

    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['a1', 'a2'] }),
      })
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { success: boolean; data: { deletedIds: string[] } }
    expect(body.success).toBe(true)
    expect(body.data.deletedIds).toEqual(['a1', 'a2'])
  })

  it('GET /api/public/assets/:id/:variant.:format returns variant bytes with cache headers', async () => {
    mockService.getPublicVariant.mockResolvedValue({
      object: {
        body: new ReadableStream(),
        httpMetadata: { contentType: 'image/webp' },
      },
      variant: { objectKey: 'assets/a1/thumb.webp' },
    })

    const response = await app.handle(
      new Request('http://localhost/api/public/assets/a1/thumb.webp')
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('max-age=31536000')
    expect(response.headers.get('content-type')).toBe('image/webp')
  })
})
