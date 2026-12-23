import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'
import type { TenantContext } from '../../tenants/tenant-context'

const mockEnv: { DB: Record<string, never>; SUPER_ADMIN_EMAILS?: string } = {
  DB: {},
  SUPER_ADMIN_EMAILS: undefined,
}

mock.module('cloudflare:workers', () => ({
  env: mockEnv,
}))

mock.module('@/database/db', () => ({
  createDb: () => ({}),
}))

const mockFindBySlug = vi.fn()
const mockFindTenantUser = vi.fn()

// R17 P1-03: SA role claims fresh-verified; fixture users really are SA in D1.
mock.module('@/users/users.repository', () => ({
  usersRepository: {
    findRoleById: vi.fn(async () => 'superadmin'),
  },
}))

mock.module('../../tenants/tenants.repository', () => ({
  tenantsRepository: {
    findBySlug: mockFindBySlug,
    findTenantUser: mockFindTenantUser,
  },
}))

const mockGetSession = vi.fn()

mock.module('@/auth/auth', () => {
  const authModule = {
    createAuth: () => ({
      api: {
        getSession: mockGetSession,
      },
    }),
  }
  return {
    ...authModule,
    createAuthForEnv: (env: { DB: unknown; BETTER_AUTH_SECRET?: string }, baseURL: string) =>
      (authModule.createAuth as (...args: unknown[]) => unknown)(env.DB, {
        secret: env.BETTER_AUTH_SECRET,
        baseURL,
      }),
  }
})

const { Elysia: MockElysia } = (await import('elysia')) as any

mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new MockElysia({ name: 'better-auth' }),
}))

const { tenantMiddleware } = (await import(`../../tenants/tenant.middleware`)) as any
const { clearTenantIsolateCache, setCachedFastActor, setTenantIsolateCacheEnabled } = (await import('../../tenants/tenant-cache')) as any

const TENANT_TIMESTAMP = '2026-02-07T00:00:00Z'

function makeTenant(id: string, slug: string, name: string, status = 'active') {
  return {
    id,
    slug,
    name,
    status,
    createdAt: TENANT_TIMESTAMP,
    updatedAt: TENANT_TIMESTAMP,
  }
}

async function fetchTenant(slug: string) {
  const app = new Elysia()
    .use(tenantMiddleware)
    .get('/test/:tenantSlug', ({ tenant }: { tenant?: TenantContext }) => ({
      tenant,
    }))

  return app.handle(
    new Request(`http://localhost/test/${slug}`, {
      method: 'GET',
      // Credential header present so session-mocked cases resolve a session
      // (header-less requests skip session resolution as anonymous).
      headers: { cookie: 'better-auth.session_token=abc' },
    })
  )
}

describe('Tenant Middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearTenantIsolateCache()
  })

  it('should resolve valid tenant slug to context', async () => {
    mockFindBySlug.mockResolvedValue(makeTenant('tenant-123', 'acme', 'Acme Corp'))

    const response = await fetchTenant('acme')

    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data).toMatchObject({
      tenant: {
        tenant: {
          id: 'tenant-123',
          slug: 'acme',
          name: 'Acme Corp',
          status: 'active',
        },
        resources: {
          mode: 'shared',
        },
      },
    })
  })

  it('should return 404 for unknown tenant slug', async () => {
    mockFindBySlug.mockResolvedValue(undefined)

    const response = await fetchTenant('unknown')

    expect(response.status).toBe(404)
    expect(mockFindBySlug).toHaveBeenCalledWith({}, 'unknown')
  })

  it('should return 403 for inactive tenant', async () => {
    mockFindBySlug.mockResolvedValue(
      makeTenant('tenant-456', 'suspended', 'Suspended Corp', 'inactive')
    )

    const response = await fetchTenant('suspended')

    expect(response.status).toBe(403)
  })

  it('should attach shared resource mode for all tenants', async () => {
    mockFindBySlug.mockResolvedValue(makeTenant('tenant-789', 'newcorp', 'New Corp'))

    const response = await fetchTenant('newcorp')

    expect(response.status).toBe(200)
    const data = (await response.json()) as { tenant?: TenantContext }
    expect(data.tenant?.resources).toEqual({ mode: 'shared' })
  })

  it('should not call tenant lookup for routes without tenantSlug param', async () => {
    vi.clearAllMocks()

    const app = new Elysia().use(tenantMiddleware).get('/status', () => ({
      status: 'ok',
    }))

    await app.handle(
      new Request('http://localhost/status', {
        method: 'GET',
      })
    )

    expect(mockFindBySlug).not.toHaveBeenCalled()
  })

  it('should expose tenant context to downstream handlers', async () => {
    mockFindBySlug.mockResolvedValue(makeTenant('tenant-999', 'testcorp', 'Test Corp'))

    const app = new Elysia()
      .use(tenantMiddleware)
      .get('/test/:tenantSlug/data', ({ tenant }: { tenant?: TenantContext }) => ({
        tenantId: tenant?.tenant.id,
        tenantName: tenant?.tenant.name,
        resourceMode: tenant?.resources.mode,
      }))

    const response = await app.handle(
      new Request('http://localhost/test/testcorp/data', {
        method: 'GET',
      })
    )

    expect(response.status).toBe(200)
    const data = await response.json()
    expect(data).toEqual({
      tenantId: 'tenant-999',
      tenantName: 'Test Corp',
      resourceMode: 'shared',
    })
  })

  describe('tenant membership verification', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      mockEnv.SUPER_ADMIN_EMAILS = undefined
    })

    it('allows authenticated user who is a tenant member', async () => {
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-123', 'acme', 'Acme Corp'))
      mockGetSession.mockResolvedValue({
        user: { id: 'user-1', email: 'user@example.com', emailVerified: true },
        session: { id: 'session-1' },
      })
      mockFindTenantUser.mockResolvedValue({
        tenantId: 'tenant-123',
        userId: 'user-1',
        role: 'admin',
        createdAt: TENANT_TIMESTAMP,
      })

      const response = await fetchTenant('acme')

      expect(response.status).toBe(200)
      expect(mockFindTenantUser).toHaveBeenCalledWith({}, 'tenant-123', 'user-1')
    })

    it('rejects authenticated user who is not a tenant member', async () => {
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-456', 'restricted', 'Restricted Corp'))
      mockGetSession.mockResolvedValue({
        user: { id: 'user-2', email: 'outsider@example.com', emailVerified: true },
        session: { id: 'session-2' },
      })
      mockFindTenantUser.mockResolvedValue(undefined)

      const response = await fetchTenant('restricted')

      expect(response.status).toBe(403)
      expect(mockFindTenantUser).toHaveBeenCalledWith({}, 'tenant-456', 'user-2')
    })

    it('allows unauthenticated requests (public routes)', async () => {
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-789', 'public', 'Public Corp'))
      mockGetSession.mockResolvedValue(undefined)

      const response = await fetchTenant('public')

      expect(response.status).toBe(200)
      expect(mockFindTenantUser).not.toHaveBeenCalled()
    })

    it('allows super-admin users without tenant membership', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = 'admin@example.com, super@example.com'
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-900', 'enterprise', 'Enterprise Corp'))
      mockGetSession.mockResolvedValue({
        user: { id: 'super-1', email: 'super@example.com', emailVerified: true },
        session: { id: 'session-super' },
      })
      mockFindTenantUser.mockResolvedValue(undefined)

      const response = await fetchTenant('enterprise')

      expect(response.status).toBe(200)
      expect(mockFindTenantUser).not.toHaveBeenCalled()
    })

    it('allows users with superadmin session role without tenant membership', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = undefined
      mockFindBySlug.mockResolvedValue(
        makeTenant('tenant-901', 'enterprise-role', 'Enterprise Role Corp')
      )
      mockGetSession.mockResolvedValue({
        user: {
          id: 'super-2',
          email: 'not-listed@example.com',
          emailVerified: true,
          role: 'superadmin',
        },
        session: { id: 'session-super-role' },
      })
      mockFindTenantUser.mockResolvedValue(undefined)

      const response = await fetchTenant('enterprise-role')

      expect(response.status).toBe(200)
      expect(mockFindTenantUser).not.toHaveBeenCalled()
    })

    it('allows users with super-admin role present on session payload without tenant membership', async () => {
      mockEnv.SUPER_ADMIN_EMAILS = undefined
      mockFindBySlug.mockResolvedValue(
        makeTenant('tenant-902', 'enterprise-session-role', 'Enterprise Session Role Corp')
      )
      mockGetSession.mockResolvedValue({
        user: { id: 'super-3', email: 'not-listed@example.com', emailVerified: true },
        session: { id: 'session-super-role-alt', role: 'super-admin' },
      })
      mockFindTenantUser.mockResolvedValue(undefined)

      const response = await fetchTenant('enterprise-session-role')

      expect(response.status).toBe(200)
      expect(mockFindTenantUser).not.toHaveBeenCalled()
    })
  })

  describe('in-isolate tenant caching (DL-10)', () => {
    beforeEach(() => {
      setTenantIsolateCacheEnabled(true)
      clearTenantIsolateCache()
    })

    afterEach(() => {
      setTenantIsolateCacheEnabled(false)
      clearTenantIsolateCache()
    })

    it('bypasses D1 lookup on second request in same isolate and clears on invalidation', async () => {
      mockFindBySlug.mockResolvedValue(
        makeTenant('tenant-isolate-1', 'isolate-test', 'Isolate Test Corp')
      )

      const app = new Elysia()
        .use(tenantMiddleware)
        .get('/test/:tenantSlug', ({ tenant }: { tenant?: TenantContext }) => ({
          id: tenant?.tenant.id,
        }))

      const res1 = await app.handle(new Request('http://localhost/test/isolate-test'))
      expect(res1.status).toBe(200)
      expect(mockFindBySlug).toHaveBeenCalledTimes(1)

      const res2 = await app.handle(new Request('http://localhost/test/isolate-test'))
      expect(res2.status).toBe(200)
      expect(mockFindBySlug).toHaveBeenCalledTimes(1)

      clearTenantIsolateCache('isolate-test')
      const res3 = await app.handle(new Request('http://localhost/test/isolate-test'))
      expect(res3.status).toBe(200)
      expect(mockFindBySlug).toHaveBeenCalledTimes(2)
    })

    it('negatively caches nonexistent tenant slug to guard against flood stampedes', async () => {
      mockFindBySlug.mockResolvedValue(undefined)

      const app = new Elysia()
        .use(tenantMiddleware)
        .get('/test/:tenantSlug', ({ tenant }: { tenant?: TenantContext }) => ({
          id: tenant?.tenant.id,
        }))

      const res1 = await app.handle(new Request('http://localhost/test/nonexistent-tenant'))
      expect(res1.status).toBe(404)
      expect(mockFindBySlug).toHaveBeenCalledTimes(1)

      const res2 = await app.handle(new Request('http://localhost/test/nonexistent-tenant'))
      expect(res2.status).toBe(404)
      expect(mockFindBySlug).toHaveBeenCalledTimes(1)

      clearTenantIsolateCache('nonexistent-tenant')
      mockFindBySlug.mockResolvedValueOnce(
        makeTenant('newly-created-id', 'nonexistent-tenant', 'Newly Created')
      )
      const res3 = await app.handle(new Request('http://localhost/test/nonexistent-tenant'))
      expect(res3.status).toBe(200)
      expect(mockFindBySlug).toHaveBeenCalledTimes(2)
    })
  })

  describe('fast-path token tenant binding (slug reuse)', () => {
    async function fetchWithFastActor(actor: Parameters<typeof setCachedFastActor>[1]) {
      const app = new Elysia()
        .use(tenantMiddleware)
        .get('/test/:tenantSlug', ({ tenant }: { tenant?: TenantContext }) => ({
          tenant,
        }))
      const request = new Request('http://localhost/test/acme', { method: 'GET' })
      setCachedFastActor(request, actor, 'acme')
      return app.handle(request)
    }

    it('rejects a token whose tenant id no longer owns the slug', async () => {
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-new', 'acme', 'Acme'))
      const response = await fetchWithFastActor({
        actorId: 'user-1',
        tenantId: 'tenant-old',
        tenantRole: 'owner',
      })
      expect(response.status).toBe(403)
    })

    it('accepts a token bound to the tenant that owns the slug', async () => {
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-new', 'acme', 'Acme'))
      const response = await fetchWithFastActor({
        actorId: 'user-1',
        tenantId: 'tenant-new',
        tenantRole: 'owner',
      })
      expect(response.status).toBe(200)
    })

    it('does not block a super-admin token on tenant-id mismatch', async () => {
      mockFindBySlug.mockResolvedValue(makeTenant('tenant-new', 'acme', 'Acme'))
      const response = await fetchWithFastActor({
        actorId: 'root-1',
        tenantId: 'tenant-old',
        isSuperAdminByToken: true,
      })
      expect(response.status).toBe(200)
    })
  })
})
