import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockFindAdminUsers = vi.fn()
const mockHasTenantContext = vi.fn(() => false)
const mockFindBySlug = vi.fn()
const mockFindTenantUser = vi.fn()
const mockEnv = {
  DB: {} as D1Database,
  SUPER_ADMIN_EMAILS: undefined as string | undefined,
}
let mockUser: {
  id: string
  email: string
  name: string
  role?: string
  emailVerified?: boolean
} = {
  id: 'user-1',
  email: 'member@example.com',
  name: 'Member',
}

mock.module('cloudflare:workers', () => ({ env: mockEnv }))
mock.module('@/database/db', () => ({ createDb: vi.fn(() => ({ select: vi.fn() })) }))
mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: mockUser }
      },
    },
  }),
}))
mock.module('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: mockHasTenantContext,
  resolveTenantBindings: () => ({ db: mockEnv.DB, kv: {} as KVNamespace, r2: {} as R2Bucket }),
}))
mock.module('@/tenants/tenants.repository', () => ({
  tenantsRepository: {
    findBySlug: mockFindBySlug,
    findTenantUser: mockFindTenantUser,
  },
}))
mock.module('./users.service', () => ({
  usersService: { findAdminUsers: mockFindAdminUsers },
}))

async function loadUsersController() {
  const module = (await import(`./users.controller`)) as any
  return module.usersController
}

const activeTenant = { id: 'tenant-acme', slug: 'acme', status: 'active' }

function buildTenantApp(usersController: Elysia, withTenantCtx: boolean) {
  return new Elysia().group('/api/tenants/:tenantSlug', (app) => {
    const scoped = withTenantCtx
      ? app.derive(() => ({ tenant: { tenant: { id: 'tenant-acme', slug: 'acme' } } }))
      : app
    return scoped.use(usersController)
  })
}

describe('usersController tenant scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEnv.SUPER_ADMIN_EMAILS = undefined
    mockUser = { id: 'user-1', email: 'member@example.com', name: 'Member' }
    mockFindAdminUsers.mockResolvedValue({ users: [], page: 1, perPage: 100 })
    mockHasTenantContext.mockReturnValue(false)
    mockFindBySlug.mockResolvedValue(activeTenant)
    mockFindTenantUser.mockResolvedValue({ role: 'member' })
  })

  it('scopes listing to the middleware tenant on tenant routes', async () => {
    mockHasTenantContext.mockReturnValue(true)
    const usersController = await loadUsersController()
    const app = buildTenantApp(usersController, true)

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/admin/users')
    )
    expect(response.status).toBe(200)
    expect(mockFindAdminUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: 'tenant-acme',
      superAdminEmails: [],
    }))
  })

  it('fails closed with 403 on tenant routes without a resolved tenant context', async () => {
    const usersController = await loadUsersController()
    const app = buildTenantApp(usersController, false)

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/admin/users')
    )
    expect(response.status).toBe(403)
    const body = (await response.json()) as { success: boolean; error: { code: string } }
    expect(body.success).toBe(false)
    expect(body.error.code).toBe('FORBIDDEN')
    expect(mockFindAdminUsers).not.toHaveBeenCalled()
  })

  it('honors an explicit ?tenant= scope on the global route for members', async () => {
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users?tenant=acme')
    )
    expect(response.status).toBe(200)
    expect(mockFindBySlug).toHaveBeenCalledWith(expect.anything(), 'acme')
    expect(mockFindTenantUser).toHaveBeenCalledWith(expect.anything(), 'tenant-acme', 'user-1')
    expect(mockFindAdminUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: 'tenant-acme',
      superAdminEmails: [],
    }))
  })

  it('rejects cross-tenant ?tenant= scope for non-members with 403', async () => {
    mockFindTenantUser.mockResolvedValue(undefined)
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users?tenant=acme')
    )
    expect(response.status).toBe(403)
    expect(mockFindAdminUsers).not.toHaveBeenCalled()
  })

  it('lets super-admin emails scope any tenant without membership', async () => {
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    // emailVerified added by r6-e-f-superadmin-email: the allowlist grant now
    // requires the mailbox proof before it can scope an arbitrary tenant.
    mockUser = {
      id: 'root-1',
      email: 'root@example.com',
      emailVerified: true,
      name: 'Root',
    }
    mockFindTenantUser.mockResolvedValue(undefined)
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users?tenant=acme')
    )
    expect(response.status).toBe(200)
    expect(mockFindTenantUser).not.toHaveBeenCalled()
    expect(mockFindAdminUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: 'tenant-acme',
      superAdminEmails: ['root@example.com'],
    }))
  })

  it('lets super-admin role scope any tenant without membership', async () => {
    mockUser = { id: 'root-1', email: 'root@example.com', name: 'Root', role: 'superadmin' }
    mockFindTenantUser.mockResolvedValue(undefined)
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users?tenant=acme')
    )
    expect(response.status).toBe(200)
    expect(mockFindTenantUser).not.toHaveBeenCalled()
  })

  it('returns 404 for an unknown explicit tenant scope', async () => {
    mockFindBySlug.mockResolvedValue(undefined)
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users?tenant=ghost')
    )
    expect(response.status).toBe(404)
    expect(mockFindAdminUsers).not.toHaveBeenCalled()
  })

  it('returns 403 for an inactive explicit tenant scope', async () => {
    mockFindBySlug.mockResolvedValue({ ...activeTenant, status: 'suspended' })
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users?tenant=acme')
    )
    expect(response.status).toBe(403)
    expect(mockFindAdminUsers).not.toHaveBeenCalled()
  })

  it('keeps the explicit global (all users) scope for super-admins', async () => {
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    mockUser = { id: 'root-1', email: 'root@example.com', name: 'Root' }
    const usersController = await loadUsersController()
    const app = new Elysia().use(usersController)

    const response = await app.handle(new Request('http://localhost/api/admin/users'))
    expect(response.status).toBe(200)
    expect(mockFindBySlug).not.toHaveBeenCalled()
    expect(mockFindAdminUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: undefined,
      superAdminEmails: ['root@example.com'],
    }))
  })

  it('rejects an explicit scope that mismatches the middleware tenant', async () => {
    mockHasTenantContext.mockReturnValue(true)
    const usersController = await loadUsersController()
    const app = buildTenantApp(usersController, true)

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/admin/users?tenant=other')
    )
    expect(response.status).toBe(403)
    expect(mockFindAdminUsers).not.toHaveBeenCalled()
  })

  it('accepts an explicit scope matching the middleware tenant slug', async () => {
    mockHasTenantContext.mockReturnValue(true)
    const usersController = await loadUsersController()
    const app = buildTenantApp(usersController, true)

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/admin/users?tenant=acme')
    )
    expect(response.status).toBe(200)
    expect(mockFindAdminUsers).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenantId: 'tenant-acme',
      superAdminEmails: [],
    }))
  })
})