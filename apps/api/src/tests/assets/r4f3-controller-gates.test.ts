/**
 * ROUND 4 / LANE r4f3-asset-lifecycle — DEFECTS 1a, 4, 5 (controller surface)
 *
 * 1a. POST /delete took `ids: t.Array(t.String())` with no ceiling, so the
 *     hard-delete fan-out had no bound at the boundary.
 * 4.  /upload awaited `ctx.request.formData()` and only then looked at the size,
 *     and nothing consulted a declared Content-Length — an oversized body was
 *     buffered, decoded, base64-copied and re-decoded before being refused.
 * 5.  An empty `filename` reached `buildOriginalKey` and produced an R2 key
 *     ending in `/original/`; the destructive role gate returned early (allowed)
 *     when there was no principal at all.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
} from '../../assets/file-policy'

const mockDb = {} as D1Database
const mockR2 = {
  get: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
} as unknown as R2Bucket

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: {} as KVNamespace, MEDIA: mockR2 },
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia(),
}))
vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: (ctx: unknown) =>
    typeof ctx === 'object' &&
    ctx !== null &&
    'tenant' in ctx &&
    typeof (ctx as { tenant: unknown }).tenant === 'object' &&
    (ctx as { tenant: unknown }).tenant !== null &&
    'tenant' in ((ctx as { tenant: unknown }).tenant as object) &&
    'resources' in ((ctx as { tenant: unknown }).tenant as object),
  getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
  resolveTenantBindings: () => ({ db: mockDb, kv: {} as KVNamespace, r2: mockR2 }),
  verifyTenantMembership: vi.fn(async () => 'owner'),
}))
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))
vi.mock('../../assets/assets.service', () => ({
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
    hardDelete: vi.fn(),
    gcSoftDeleted: vi.fn(),
    semanticSearch: vi.fn(),
  },
}))

import { assetsService } from '../../assets/assets.service'

const { assetsController } = await import(`../../assets/assets.controller`)
const { buildOriginalKey } = await import(`../../assets/r2-keys`)

const mockService = assetsService as unknown as {
  upload: ReturnType<typeof vi.fn>
  softDelete: ReturnType<typeof vi.fn>
  deleteMany: ReturnType<typeof vi.fn>
  hardDelete: ReturnType<typeof vi.fn>
  gcSoftDeleted: ReturnType<typeof vi.fn>
}

function makeTenantApp(role?: string, tenantId = 't1') {
  return new Elysia()
    .derive(() => ({
      tenant: {
        tenant: { id: tenantId, slug: 'acme', name: 'Acme', status: 'active' },
        resources: { mode: 'shared' as const },
      },
      ...(role !== undefined ? { user: { id: 'u1', email: 'user@example.com', role } } : {}),
    }))
    .use(assetsController)
}

const DELETE_PATH = '/api/admin/assets/delete'
const UPLOAD_PATH = '/api/admin/assets/upload'

function json(ids: string[]) {
  return new Request(`http://localhost${DELETE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  const service = assetsService as unknown as Record<string, ReturnType<typeof vi.fn>>
  for (const method of ['softDelete', 'deleteMany', 'hardDelete', 'gcSoftDeleted']) {
    if (typeof service[method] !== 'function') service[method] = vi.fn()
  }
  mockService.deleteMany.mockResolvedValue({ deletedIds: ['a1'] })
  mockService.softDelete.mockResolvedValue({ deletedIds: ['a1'] })
  mockService.hardDelete.mockResolvedValue({ deletedIds: ['a1'], r2Failures: [] })
  mockService.gcSoftDeleted.mockResolvedValue({ deletedIds: [], r2Failures: [] })
  mockService.upload.mockResolvedValue({ id: 'a1', variants: [] })
})

describe('POST /delete batch ceiling', () => {
  it('rejects more than 100 ids at the boundary without calling the service', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `a${i}`)
    const response = await makeTenantApp('admin').handle(json(ids))

    expect(response.status).toBe(422)
    expect(mockService.deleteMany).not.toHaveBeenCalled()
  })

  it('accepts exactly 100 ids', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `a${i}`)
    const response = await makeTenantApp('admin').handle(json(ids))

    expect(response.status).toBe(200)
    expect(mockService.deleteMany).toHaveBeenCalledTimes(1)
  })
})

describe('POST /upload declared-size gate', () => {
  it('refuses an absurd declared Content-Length before the body is parsed', async () => {
    // The body is deliberately unparseable JSON: a 413 proves the parse stage
    // was never reached, where a 400/422 would prove it was.
    const response = await makeTenantApp('admin').handle(
      new Request(`http://localhost${UPLOAD_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(64 * 1024 * 1024),
        },
        body: '{"this":"never-parses"',
      })
    )

    expect(response.status).toBe(413)
    expect(mockService.upload).not.toHaveBeenCalled()
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('PAYLOAD_TOO_LARGE')
  })

  it('refuses an undeclared (chunked) upload with 411 before any buffering', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"file":"chunked"}'))
        controller.close()
      },
    })
    const request = new Request(`http://localhost${UPLOAD_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    })
    expect(request.headers.get('content-length')).toBeNull()

    const response = await makeTenantApp('admin').handle(request)

    expect(response.status).toBe(411)
    expect(mockService.upload).not.toHaveBeenCalled()
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('LENGTH_REQUIRED')
  })

  it('refuses a body over the tenant cap before the upload payload is handled', async () => {
    const app = new Elysia()
      .derive(() => ({
        tenant: {
          tenant: {
            id: 't1',
            slug: 'acme',
            name: 'Acme',
            status: 'active',
            mediaUploadMaxBytes: 1024,
          },
          resources: { mode: 'shared' as const },
        },
        user: { id: 'u1', email: 'user@example.com', role: 'admin' },
      }))
      .use(assetsController)

    // Declared length sits above the tenant cap but below the server hard
    // ceiling, so this can only be answered by the tenant-cap gate. The body is
    // an empty JSON object: had the payload parser run first it would have
    // answered 400 "Upload payload requires filename...".
    const response = await app.handle(
      new Request(`http://localhost${UPLOAD_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(9 * 1024 * 1024),
        },
        body: '{}',
      })
    )

    expect(response.status).toBe(413)
    expect(mockService.upload).not.toHaveBeenCalled()
    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.error?.code).toBe('PAYLOAD_TOO_LARGE')
  })

  it('still accepts a small upload', async () => {
    const response = await makeTenantApp('admin').handle(
      new Request(`http://localhost${UPLOAD_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(
            new TextEncoder().encode(
              JSON.stringify({
                filename: 'image.jpg',
                mimeType: 'image/jpeg',
                contentBase64: btoa('hello'),
              })
            ).byteLength
          ),
        },
        body: JSON.stringify({
          filename: 'image.jpg',
          mimeType: 'image/jpeg',
          contentBase64: btoa('hello'),
        }),
      })
    )
    expect(response.status).toBe(201)
  })
})

describe('POST /upload filename requirement', () => {
  for (const filename of ['', '   ']) {
    it(`rejects an empty filename ${JSON.stringify(filename)}`, async () => {
      const response = await makeTenantApp('admin').handle(
        new Request(`http://localhost${UPLOAD_PATH}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(
              new TextEncoder().encode(
                JSON.stringify({
                  filename,
                  mimeType: 'image/jpeg',
                  contentBase64: btoa('hello'),
                })
              ).byteLength
            ),
          },
          body: JSON.stringify({
            filename,
            mimeType: 'image/jpeg',
            contentBase64: btoa('hello'),
          }),
        })
      )

      expect(response.status).toBe(400)
      expect(mockService.upload).not.toHaveBeenCalled()
    })
  }

  it('never builds an R2 key ending in /original/ for a blank name', () => {
    const key = buildOriginalKey('t1', 'a1', '   ')
    expect(key.endsWith('/original/')).toBe(false)
    expect(key).toBe('tenants/t1/assets/a1/original/upload.bin')
  })
})

describe('destructive role gate fails closed', () => {
  const DESTRUCTIVE: Array<[string, RequestInit]> = [
    ['/api/admin/assets/a1', { method: 'DELETE' }],
    [
      DELETE_PATH,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['a1'] }),
      },
    ],
    [
      '/api/admin/assets/gc',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ olderThanDays: 30 }),
      },
    ],
    ['/api/admin/assets/a1/permanent', { method: 'DELETE' }],
  ]

  it('denies a destructive request with no principal instead of failing open', async () => {
    for (const [path, init] of DESTRUCTIVE) {
      const response = await makeTenantApp().handle(new Request(`http://localhost${path}`, init))
      expect(response.status).toBe(403)
      const body = (await response.json()) as { success: boolean; error?: { code?: string } }
      expect(body.success).toBe(false)
      expect(body.error?.code).toBe('FORBIDDEN')
    }
    expect(mockService.softDelete).not.toHaveBeenCalled()
    expect(mockService.deleteMany).not.toHaveBeenCalled()
    expect(mockService.hardDelete).not.toHaveBeenCalled()
    expect(mockService.gcSoftDeleted).not.toHaveBeenCalled()
  })

  it('keeps allowing global editor/admin/super_admin principals', async () => {
    for (const role of ['editor', 'admin', 'super_admin']) {
      for (const [path, init] of DESTRUCTIVE) {
        const response = await makeTenantApp(role).handle(
          new Request(`http://localhost${path}`, init)
        )
        expect(response.status).toBe(200)
      }
    }
  })

  it('denies a viewer with no cached tenant membership', async () => {
    const response = await makeTenantApp('viewer').handle(
      new Request(`http://localhost${DELETE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['a1'] }),
      })
    )
    expect(response.status).toBe(403)
  })

  it('does not gate non-destructive reads', async () => {
    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/assets/config')
    )
    expect(response.status).toBe(200)
  })
})
