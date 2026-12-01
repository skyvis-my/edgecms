import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = {} as KVNamespace
const mockR2 = { get: vi.fn() } as unknown as R2Bucket
const mockWorkerEnv: Record<string, unknown> = {
  DB: mockDb,
  CACHE: mockKv,
  MEDIA: mockR2,
  PREVIEW_SECRET: 'test-preview-secret',
}

vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive: () => ({ user: { id: 'u1', role: 'editor' }, session: { role: 'editor' } }),
    },
  }),
}))
vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: mockWorkerEnv,
    tenantCtx: undefined,
    db: mockDb,
    kv: mockKv,
    r2: mockR2,
  })),
}))

const assetsService = { getPublicVariant: vi.fn(), resolvePublicVariant: vi.fn() }
vi.mock('@/assets/assets.service', () => ({
  assetsService,
  DEFAULT_ASSET_UPLOAD_MAX_BYTES: 5 * 1024 * 1024,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION: 2048,
}))

const publicService = {
  getCollectionList: vi.fn(),
  getCollectionEntry: vi.fn(),
  getSingletonEntry: vi.fn(),
  getAssetVariant: vi.fn(),
}
vi.mock('@/public/public.service', () => ({ publicService }))

const previewToken = {
  generatePreviewToken: vi.fn(),
  verifyPreviewToken: vi.fn(),
  // Pass-through projection. This file pins route BOUNDS, not the echoed shape
  // (public.controller.security.test.ts owns that); a `vi.fn()` here would be
  // blanked by clearAllMocks() and turn the valid path into an empty body.
  toPreviewTokenClaims: (payload: Record<string, unknown>) => ({ ...payload }),
}
vi.mock('@/public/preview-token', () => previewToken)

const { publicController } = await import(`../../public/public.controller?bypass=${Date.now()}`)

const app = new Elysia().use(publicController)

/** Comfortably past every documented identifier shape (uuid 36, slug, variant, token). */
const OVERLONG = 'a'.repeat(4096)

// Elysia/TypeBox answers a schema rejection with 422 VALIDATION_ERROR, which is this repo's
// established convention (rbac, tenants, webhooks and assets controller tests all pin 422).
// The load-bearing assertion in each case below is that the service spy was never called:
// bounds that fire after the D1 read would be worthless.

function get(path: string) {
  return app.handle(new Request(`http://localhost${path}`))
}

describe('d2: public route identifier bounds', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    publicService.getCollectionList.mockResolvedValue({
      success: false,
      error: { status: 404, message: 'not found' },
    })
    publicService.getCollectionEntry.mockResolvedValue({
      success: false,
      error: { status: 404, message: 'not found' },
    })
    publicService.getSingletonEntry.mockResolvedValue({
      success: false,
      error: { status: 404, message: 'not found' },
    })
    publicService.getAssetVariant.mockResolvedValue({
      success: false,
      error: { status: 404, message: 'not found' },
    })
    assetsService.getPublicVariant.mockResolvedValue(null)
  })

  it('rejects an over-long assetId on the three-segment route before any service call', async () => {
    const response = await get(`/api/public/assets/${OVERLONG}/md/webp`)

    expect(response.status).toBe(422)
    expect(assetsService.getPublicVariant).not.toHaveBeenCalled()
    expect(publicService.getAssetVariant).not.toHaveBeenCalled()
  })

  it('rejects an over-long variant before any service call', async () => {
    const response = await get(`/api/public/assets/a1/${OVERLONG}/webp`)

    expect(response.status).toBe(422)
    expect(assetsService.getPublicVariant).not.toHaveBeenCalled()
    expect(publicService.getAssetVariant).not.toHaveBeenCalled()
  })

  it('rejects an over-long format before any service call', async () => {
    const response = await get(`/api/public/assets/a1/md/${OVERLONG}`)

    expect(response.status).toBe(422)
    expect(assetsService.getPublicVariant).not.toHaveBeenCalled()
    expect(publicService.getAssetVariant).not.toHaveBeenCalled()
  })

  it('rejects an over-long assetId on the two-segment route', async () => {
    const response = await get(`/api/public/assets/${OVERLONG}/md`)

    expect(response.status).toBe(422)
    expect(publicService.getAssetVariant).not.toHaveBeenCalled()
  })

  it('rejects an over-long assetId on the bare asset route', async () => {
    const response = await get(`/api/public/assets/${OVERLONG}`)

    expect(response.status).toBe(422)
    expect(publicService.getAssetVariant).not.toHaveBeenCalled()
  })

  it('rejects an over-long collectionSlug on the list route', async () => {
    const response = await get(`/api/public/${OVERLONG}`)

    expect(response.status).toBe(422)
    expect(publicService.getCollectionList).not.toHaveBeenCalled()
  })

  it('rejects an over-long entryIdOrSlug on the entry route', async () => {
    const response = await get(`/api/public/posts/${OVERLONG}`)

    expect(response.status).toBe(422)
    expect(publicService.getCollectionEntry).not.toHaveBeenCalled()
  })

  it('rejects an over-long collectionSlug on the entry route', async () => {
    const response = await get(`/api/public/${OVERLONG}/entry-1`)

    expect(response.status).toBe(422)
    expect(publicService.getCollectionEntry).not.toHaveBeenCalled()
  })

  it('rejects an over-long collectionSlug on the singleton route', async () => {
    const response = await get(`/api/public/singleton/${OVERLONG}`)

    expect(response.status).toBe(422)
    expect(publicService.getSingletonEntry).not.toHaveBeenCalled()
  })

  it('rejects an over-long preview token without decoding it', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/public/preview-token/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: OVERLONG }),
      })
    )

    expect(response.status).toBe(422)
    expect(previewToken.verifyPreviewToken).not.toHaveBeenCalled()
  })

  it('rejects over-long preview mint fields without generating', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/public/preview-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantSlug: OVERLONG, previewUrl: 'u'.repeat(200_000) }),
      })
    )

    expect(response.status).toBe(422)
    expect(previewToken.generatePreviewToken).not.toHaveBeenCalled()
  })

  it.each([
    [36, 'a uuid-shaped assetId'],
    [120, 'a long collection slug'],
    [64, 'a long variant name'],
  ])('still serves a %d-character identifier (%s)', async (len) => {
    const response = await get(`/api/public/${'s'.repeat(len)}`)

    expect(response.status).not.toBe(422)
    expect(publicService.getCollectionList).toHaveBeenCalledTimes(1)
  })
})
