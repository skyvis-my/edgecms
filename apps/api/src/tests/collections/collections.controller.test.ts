import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockCollectionsService = {
  findAll: vi.fn(),
  findByIdOrSlug: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  deleteById: vi.fn(),
}

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: {} as KVNamespace, MEDIA: {} as R2Bucket },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'user-1' } }
      },
    },
  }),
}))

vi.mock('../../collections/collections.service', () => ({
  collectionsService: mockCollectionsService,
}))

const { collectionsController } = await import(
  `../../collections/collections.controller?bypass=${Date.now()}`
)

describe('collectionsController', () => {
  const app = new Elysia().use(collectionsController)
  const makeTenantApp = (tenantId = 't1') =>
    new Elysia()
      .derive(() => ({
        tenant: {
          tenant: { id: tenantId, slug: 'acme', name: 'Acme', status: 'active' },
          resources: { mode: 'shared' as const },
        },
      }))
      .use(collectionsController)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('GET / returns 400 TENANT_REQUIRED when no tenant context', async () => {
    const response = await app.handle(new Request('http://localhost/api/admin/collections'))
    expect(response.status).toBe(400)
    const body = (await response.json()) as { success: boolean; error: { code: string } }
    expect(body.success).toBe(false)
    expect(body.error.code).toBe('TENANT_REQUIRED')
    expect(mockCollectionsService.findAll).not.toHaveBeenCalled()
  })

  it('GET /:collectionIdOrSlug returns 400 TENANT_REQUIRED when no tenant context', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/admin/collections/c1')
    )
    expect(response.status).toBe(400)
    const body = (await response.json()) as { success: boolean; error: { code: string } }
    expect(body.error.code).toBe('TENANT_REQUIRED')
    expect(mockCollectionsService.findByIdOrSlug).not.toHaveBeenCalled()
  })

  it('GET / returns data on success', async () => {
    mockCollectionsService.findAll.mockResolvedValue({ success: true, data: [{ id: 'c1' }] })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/collections')
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, data: [{ id: 'c1' }] })
    expect(mockCollectionsService.findAll).toHaveBeenCalledWith(expect.anything(), 't1')
  })

  it('GET /:collectionIdOrSlug returns error envelope on failure', async () => {
    mockCollectionsService.findByIdOrSlug.mockResolvedValue({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })

    const response = await makeTenantApp('t2').handle(
      new Request('http://localhost/api/admin/collections/missing')
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })
    expect(mockCollectionsService.findByIdOrSlug).toHaveBeenCalledWith(
      expect.anything(),
      'missing',
      't2'
    )
  })

  it('POST / returns 201 on success', async () => {
    mockCollectionsService.create.mockResolvedValue({ success: true, data: { id: 'c2' } })

    const response = await makeTenantApp('t2').handle(
      new Request('http://localhost/api/admin/collections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Posts', fields: [] }),
      })
    )

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ success: true, data: { id: 'c2' } })
    expect(mockCollectionsService.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: 'Posts' }),
      't2'
    )
  })

  it('POST / accepts optional slug in request body', async () => {
    mockCollectionsService.create.mockResolvedValue({ success: true, data: { id: 'c2' } })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/collections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Posts', slug: 'posts', fields: [] }),
      })
    )

    expect(response.status).toBe(201)
    expect(mockCollectionsService.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ slug: 'posts' }),
      't1'
    )
  })

  it('POST / returns 400 on service failure', async () => {
    mockCollectionsService.create.mockResolvedValue({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'bad' },
    })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/collections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Posts', fields: [] }),
      })
    )

    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'VALIDATION_ERROR'
    )
  })

  it('PUT /:collectionId maps NOT_FOUND to 404', async () => {
    mockCollectionsService.update.mockResolvedValue({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/collections/missing', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })
    )

    expect(response.status).toBe(404)
    expect(mockCollectionsService.update).toHaveBeenCalledWith(
      expect.anything(),
      'missing',
      expect.objectContaining({ name: 'Updated' }),
      't1',
      // The update route must hand the cache layer to the service, or a rename
      // leaves the pre-update snapshot reachable until TTL.
      expect.objectContaining({ kv: expect.anything(), env: expect.anything() })
    )
  })

  it('DELETE /:collectionId returns 404 on failure', async () => {
    mockCollectionsService.deleteById.mockResolvedValue({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/collections/missing', { method: 'DELETE' })
    )

    expect(response.status).toBe(404)
    expect(mockCollectionsService.deleteById).toHaveBeenCalledWith(
      expect.anything(),
      'missing',
      't1',
      expect.objectContaining({ kv: expect.anything(), env: expect.anything() })
    )
  })

  it('POST/PUT/DELETE return 400 TENANT_REQUIRED without tenant context', async () => {
    const post = await app.handle(
      new Request('http://localhost/api/admin/collections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Posts', fields: [] }),
      })
    )
    expect(post.status).toBe(400)
    expect(((await post.json()) as { error: { code: string } }).error.code).toBe('TENANT_REQUIRED')

    const put = await app.handle(
      new Request('http://localhost/api/admin/collections/c1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' }),
      })
    )
    expect(put.status).toBe(400)
    expect(((await put.json()) as { error: { code: string } }).error.code).toBe('TENANT_REQUIRED')

    const del = await app.handle(
      new Request('http://localhost/api/admin/collections/c1', { method: 'DELETE' })
    )
    expect(del.status).toBe(400)
    expect(((await del.json()) as { error: { code: string } }).error.code).toBe('TENANT_REQUIRED')

    expect(mockCollectionsService.create).not.toHaveBeenCalled()
    expect(mockCollectionsService.update).not.toHaveBeenCalled()
    expect(mockCollectionsService.deleteById).not.toHaveBeenCalled()
  })
})
