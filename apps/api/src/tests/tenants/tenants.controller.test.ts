import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockRepo = {
  findAll: vi.fn(),
  findById: vi.fn(),
  findBySlug: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  deleteById: vi.fn(),
  findUserTenants: vi.fn(),
  findTenantUsers: vi.fn(),
  findTenantUser: vi.fn(),
  addUserToTenant: vi.fn(),
  removeUserFromTenant: vi.fn(),
  updateUserRole: vi.fn(),
  getResources: vi.fn(),
  setResources: vi.fn(),
  deleteResources: vi.fn(),
}

const mockEnv = {
  DB: mockDb,
  CACHE: {} as KVNamespace,
  MEDIA: {} as R2Bucket,
  SUPER_ADMIN_EMAILS: undefined as string | undefined,
}

vi.mock('cloudflare:workers', () => ({
  env: mockEnv,
}))
vi.mock('@/database/db', () => ({
  createDb: () => mockDb,
}))
let mockUser = { id: 'u1', email: 'admin@example.com' }

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia()
    .macro({
      auth: {
        resolve() {
          return { user: mockUser }
        },
      },
    })
    .onBeforeHandle(() => {}),
}))
vi.mock('../../tenants/tenants.repository', () => ({
  tenantsRepository: mockRepo,
}))

const { tenantsController } = await import(`../../tenants/tenants.controller?bypass=${Date.now()}`)

describe('tenantsController (repo-backed)', () => {
  const app = new Elysia().use(tenantsController)

  beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(
      'mock-uuid' as `${string}-${string}-${string}-${string}-${string}`
    )
  })

  it('GET / returns tenant list', async () => {
    mockRepo.findAll.mockResolvedValueOnce([
      { id: 't1', slug: 'acme', name: 'Acme', status: 'active' },
    ])
    const response = await app.handle(new Request('http://localhost/api/admin/tenants'))
    expect(response.status).toBe(200)
  })

  it('GET /:slug returns NOT_FOUND envelope for unknown tenant', async () => {
    mockRepo.findById.mockResolvedValueOnce(undefined)
    mockRepo.findBySlug.mockResolvedValueOnce(undefined)
    const response = await app.handle(new Request('http://localhost/api/admin/tenants/missing'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { success: boolean; error: { code: string } }
    expect(body.success).toBe(false)
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('POST / maps create success and conflict', async () => {
    mockRepo.findBySlug.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: 't1' })
    mockRepo.create.mockResolvedValueOnce({
      id: 'mock-uuid',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const create = await app.handle(
      new Request('http://localhost/api/admin/tenants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      })
    )
    expect(create.status).toBe(201)

    const conflict = await app.handle(
      new Request('http://localhost/api/admin/tenants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
      })
    )
    expect(conflict.status).toBe(409)
  })

  it('POST / accepts localeCatalog in payload', async () => {
    mockRepo.findBySlug.mockResolvedValueOnce(undefined)
    mockRepo.create.mockResolvedValueOnce({
      id: 'mock-uuid',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      localeCatalog: ['en', 'fr'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    const create = await app.handle(
      new Request('http://localhost/api/admin/tenants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', slug: 'acme', localeCatalog: ['en', 'fr'] }),
      })
    )
    expect(create.status).toBe(201)
  })

  it('PUT /:slug maps resolution and validation statuses', async () => {
    const tenant = {
      id: 't1',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    mockRepo.findById.mockImplementation(async (_db: unknown, id: string) =>
      id === 't1' ? tenant : undefined
    )
    mockRepo.findBySlug.mockResolvedValueOnce(undefined).mockResolvedValue(tenant)
    mockRepo.update.mockResolvedValueOnce(undefined)

    const notFound = await app.handle(
      new Request('http://localhost/api/admin/tenants/missing', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x' }),
      })
    )
    expect(notFound.status).toBe(404)

    const bad = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slug: 'Bad_Slug' }),
      })
    )
    expect(bad.status).toBe(400)

    const missingAfterUpdate = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'new name' }),
      })
    )
    expect(missingAfterUpdate.status).toBe(404)
  })

  it('DELETE /:slug returns success when resolved tenant is deleted', async () => {
    const tenant = {
      id: 't1',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    mockRepo.findById.mockImplementation(async (_db: unknown, id: string) =>
      id === 't1' ? tenant : undefined
    )
    mockRepo.findBySlug.mockResolvedValue(tenant)
    mockRepo.deleteById.mockResolvedValueOnce(true)

    const deleted = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme', { method: 'DELETE' })
    )
    expect(deleted.status).toBe(200)
  })

  it('DELETE /:slug maps resolve and delete failures to 404', async () => {
    const tenant = {
      id: 't1',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    mockRepo.findById.mockResolvedValue(undefined)
    mockRepo.findBySlug.mockResolvedValueOnce(undefined).mockResolvedValueOnce(tenant)
    mockRepo.deleteById.mockResolvedValueOnce(false)

    const unresolved = await app.handle(
      new Request('http://localhost/api/admin/tenants/missing', { method: 'DELETE' })
    )
    expect(unresolved.status).toBe(404)

    const missingDelete = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme', { method: 'DELETE' })
    )
    expect(missingDelete.status).toBe(404)
  })

  it('user routes map success states', async () => {
    const tenant = {
      id: 't1',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    mockRepo.findById.mockImplementation(async (_db: unknown, id: string) =>
      id === 't1' ? tenant : undefined
    )
    mockRepo.findBySlug.mockResolvedValue(tenant)
    mockRepo.findTenantUsers.mockResolvedValueOnce([])
    mockRepo.findTenantUser.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ userId: 'u2' })
    mockRepo.addUserToTenant.mockResolvedValueOnce({
      tenantId: 't1',
      userId: 'u2',
      role: 'member',
      createdAt: new Date().toISOString(),
    })
    mockRepo.removeUserFromTenant.mockResolvedValueOnce(true)
    mockRepo.updateUserRole.mockResolvedValueOnce({
      tenantId: 't1',
      userId: 'u2',
      role: 'admin',
      createdAt: new Date().toISOString(),
    })

    const users = await app.handle(new Request('http://localhost/api/admin/tenants/acme/users'))
    expect(users.status).toBe(200)

    const add = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: 'u2', role: 'member' }),
      })
    )
    expect(add.status).toBe(201)

    const remove = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme/users/u2', { method: 'DELETE' })
    )
    expect(remove.status).toBe(200)

    const patch = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme/users/u2', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'admin' }),
      })
    )
    expect(patch.status).toBe(200)
  })

  it('user routes map failure statuses', async () => {
    const tenant = {
      id: 't1',
      slug: 'acme',
      name: 'Acme',
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    mockRepo.findById.mockImplementation(async (_db: unknown, id: string) =>
      id === 't1' ? tenant : undefined
    )
    mockRepo.findBySlug.mockResolvedValueOnce(undefined).mockResolvedValue(tenant)
    mockRepo.findTenantUser.mockResolvedValueOnce(undefined)
    mockRepo.addUserToTenant.mockResolvedValueOnce(undefined)
    mockRepo.removeUserFromTenant.mockResolvedValueOnce(false)
    mockRepo.updateUserRole.mockResolvedValueOnce(undefined)

    const users = await app.handle(new Request('http://localhost/api/admin/tenants/acme/users'))
    expect(users.status).toBe(404)

    const add = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: 'u2', role: 'member' }),
      })
    )
    expect(add.status).toBe(409)

    const remove = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme/users/u2', { method: 'DELETE' })
    )
    expect(remove.status).toBe(404)

    const patch = await app.handle(
      new Request('http://localhost/api/admin/tenants/acme/users/u2', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'admin' }),
      })
    )
    expect(patch.status).toBe(404)
  })

  describe('super-admin authorization', () => {
    beforeEach(() => {
      vi.resetAllMocks()
      mockRepo.findAll.mockResolvedValue([])
    })

    it('allows access when SUPER_ADMIN_EMAILS is not set (dev mode)', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = undefined
      mockUser = { id: 'u1', email: 'anyone@example.com' }

      const response = await app.handle(new Request('http://localhost/api/admin/tenants'))
      expect(response.status).toBe(200)
    })

    it('allows super-admin user when email is in SUPER_ADMIN_EMAILS', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = 'admin@example.com,superuser@example.com'
      mockUser = { id: 'u1', email: 'admin@example.com' }

      const response = await app.handle(new Request('http://localhost/api/admin/tenants'))
      expect(response.status).toBe(200)
    })

    it('allows super-admin user with different case', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = 'ADMIN@EXAMPLE.COM'
      mockUser = { id: 'u1', email: 'admin@example.com' }

      const response = await app.handle(new Request('http://localhost/api/admin/tenants'))
      expect(response.status).toBe(200)
    })

    it('rejects non-super-admin user when SUPER_ADMIN_EMAILS is set', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = 'admin@example.com'
      mockUser = { id: 'u2', email: 'user@example.com' }

      const response = await app.handle(new Request('http://localhost/api/admin/tenants'))
      expect(response.status).toBe(403)
      const body = (await response.json()) as {
        success: boolean
        error: { code: string; message: string }
      }
      expect(body.success).toBe(false)
      expect(body.error.code).toBe('FORBIDDEN')
      expect(body.error.message).toBe('Super-admin access required')
    })

    it('handles multiple super-admin emails with whitespace', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = ' admin@example.com , superuser@example.com , owner@example.com '
      mockUser = { id: 'u3', email: 'owner@example.com' }

      const response = await app.handle(new Request('http://localhost/api/admin/tenants'))
      expect(response.status).toBe(200)
    })
  })
})
