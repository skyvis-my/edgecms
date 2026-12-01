/**
 * r3-env-trust-defaults / D1 + D3
 *
 * The `SUPER_ADMIN_DEV_MODE` bypass in tenants.controller.ts unlocks tenant
 * create/delete and member role grants for ANY authenticated user. It must only
 * mean something inside a recognised development environment, and a deployed
 * worker must refuse it even when the variable is still set.
 */
import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockEnv: {
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
  ENVIRONMENT?: string
  SUPER_ADMIN_EMAILS?: string
  SUPER_ADMIN_DEV_MODE?: string
} = {
  DB: mockDb,
  CACHE: {} as KVNamespace,
  MEDIA: {} as R2Bucket,
  ENVIRONMENT: 'development',
  SUPER_ADMIN_EMAILS: undefined,
  SUPER_ADMIN_DEV_MODE: 'true',
}

let mockUser: { id: string; email: string; role?: string; emailVerified?: boolean } = {
  id: 'u1',
  email: 'viewer@example.com',
}

const mockService = {
  findAll: vi.fn(),
  findByIdOrSlug: vi.fn(),
  findByIdOrSlugWithUsers: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  deleteById: vi.fn(),
  findTenantUsers: vi.fn(),
  findTenantUsersWithDetails: vi.fn(),
  addUserToTenant: vi.fn(),
  removeUserFromTenant: vi.fn(),
  updateUserRole: vi.fn(),
}

const mockBumpAuthRevision = vi.fn(async () => {})

mock.module('cloudflare:workers', () => ({ env: mockEnv }))
mock.module('@/database/db', () => ({ createDb: () => mockDb }))
mock.module('@/auth/auth-revision', () => ({ bumpAuthRevision: mockBumpAuthRevision }))
mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia()
    .macro({
      auth: {
        derive() {
          return { user: mockUser }
        },
      },
    })
    .onBeforeHandle(() => {}),
}))
mock.module('../../tenants/tenants.service', () => ({ tenantsService: mockService }))

const { tenantsController } = await import(`../../tenants/tenants.controller?bypass=${Date.now()}`)

const app = new Elysia().use(tenantsController)

/** Every super-admin mount that the bypass unlocks. */
const mutatingRequests: Array<{ label: string; run: () => Promise<Response> }> = [
  {
    label: 'POST / (create tenant)',
    run: () =>
      app.handle(
        new Request('http://localhost:8787/api/admin/tenants', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
        })
      ),
  },
  {
    label: 'DELETE /:tenantSlug (delete tenant)',
    run: () =>
      app.handle(new Request('http://localhost:8787/api/admin/tenants/acme', { method: 'DELETE' })),
  },
  {
    label: 'POST /:tenantSlug/users (add member)',
    run: () =>
      app.handle(
        new Request('http://localhost:8787/api/admin/tenants/acme/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId: 'u2', role: 'owner' }),
        })
      ),
  },
  {
    label: 'PUT /:tenantSlug/users/:userId (change role)',
    run: () =>
      app.handle(
        new Request('http://localhost:8787/api/admin/tenants/acme/users/u2', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'admin' }),
        })
      ),
  },
]

function armAllowPathServices() {
  mockService.findAll.mockResolvedValue({ success: true, data: [] })
  mockService.findByIdOrSlug.mockResolvedValue({ success: true, data: { id: 't1' } })
  mockService.create.mockResolvedValue({ success: true, data: { id: 't1', slug: 'acme' } })
  mockService.deleteById.mockResolvedValue({ success: true, data: { id: 't1' } })
  mockService.addUserToTenant.mockResolvedValue({ success: true, data: { tenantId: 't1', userId: 'u2' } })
  mockService.updateUserRole.mockResolvedValue({ success: true, data: { tenantId: 't1', userId: 'u2' } })
}

describe('tenants super-admin bypass is environment-gated', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    armAllowPathServices()
    mockEnv.ENVIRONMENT = 'development'
    mockEnv.SUPER_ADMIN_EMAILS = undefined
    mockEnv.SUPER_ADMIN_DEV_MODE = 'true'
    mockUser = { id: 'u1', email: 'viewer@example.com' }
  })

  it.each(mutatingRequests.map((r) => [r.label, r] as const))(
    '%s is refused in production with SUPER_ADMIN_DEV_MODE=true and no SUPER_ADMIN_EMAILS',
    async (_label, request) => {
      mockEnv.ENVIRONMENT = 'production'
      mockUser = { id: 'u1', email: 'viewer@example.com', role: 'member' }

      const response = await request.run()

      expect(response.status).toBe(403)
      expect(mockService.create).not.toHaveBeenCalled()
      expect(mockService.deleteById).not.toHaveBeenCalled()
      expect(mockService.addUserToTenant).not.toHaveBeenCalled()
      expect(mockService.updateUserRole).not.toHaveBeenCalled()
      expect(mockBumpAuthRevision).not.toHaveBeenCalled()
    }
  )

  it('refuses the bypass when the environment marker is absent (fail closed)', async () => {
    mockEnv.ENVIRONMENT = undefined
    mockEnv.SUPER_ADMIN_DEV_MODE = 'true'

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(403)
    expect(mockService.findAll).not.toHaveBeenCalled()
  })

  it('refuses the bypass in staging and for an unrecognised marker', async () => {
    for (const marker of ['staging', 'Prod', 'preproduction', '']) {
      mockEnv.ENVIRONMENT = marker

      const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

      expect(response.status).toBe(403)
    }
    expect(mockService.findAll).not.toHaveBeenCalled()
  })

  it('keeps refusing after SUPER_ADMIN_EMAILS is configured but the caller is not listed', async () => {
    mockEnv.ENVIRONMENT = 'production'
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    mockUser = { id: 'u1', email: 'viewer@example.com', role: 'member' }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(403)
  })

  it('still allows a genuinely local development loop with SUPER_ADMIN_DEV_MODE=true', async () => {
    mockEnv.ENVIRONMENT = 'development'
    mockEnv.SUPER_ADMIN_DEV_MODE = 'true'
    mockUser = { id: 'u1', email: 'viewer@example.com', role: 'member' }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(200)
    expect(mockService.findAll).toHaveBeenCalledTimes(1)
  })

  it.each(['development', 'dev', 'local', 'test'] as const)(
    'allows the bypass for recognised dev marker "%s" via a member-granting route',
    async (marker) => {
      mockEnv.ENVIRONMENT = marker

      const response = await app.handle(
        new Request('http://localhost:8787/api/admin/tenants/acme/users', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId: 'u2', role: 'owner' }),
        })
      )

      expect(response.status).toBe(201)
      expect(mockService.addUserToTenant).toHaveBeenCalledTimes(1)
    }
  )

  // CORRECTED by r6-e-f-superadmin-email. This test previously armed a user with
  // no emailVerified and asserted 200 — it was the escalation written down: an
  // allowlisted address with no proof of mailbox control unlocked global tenant
  // CRUD. The intent ("an allowlisted owner needs no dev-mode bypass") survives;
  // it now carries the evidence the grant is built on.
  it('does not require dev mode for a verified configured super-admin email in production', async () => {
    mockEnv.ENVIRONMENT = 'production'
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    mockEnv.SUPER_ADMIN_DEV_MODE = undefined
    mockUser = { id: 'u1', email: 'ROOT@example.com', emailVerified: true }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(200)
  })

  it('refuses a configured super-admin email in production when the address is unverified', async () => {
    mockEnv.ENVIRONMENT = 'production'
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    mockEnv.SUPER_ADMIN_DEV_MODE = undefined
    mockUser = { id: 'u1', email: 'ROOT@example.com', emailVerified: false }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(403)
    expect(mockService.findAll).not.toHaveBeenCalled()
  })

  it('refuses an allowlisted email that carries no verification flag at all (fail closed)', async () => {
    mockEnv.ENVIRONMENT = 'production'
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    mockEnv.SUPER_ADMIN_DEV_MODE = undefined
    mockUser = { id: 'u1', email: 'root@example.com' }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(403)
  })

  it('does not require dev mode for a superadmin role in production', async () => {
    mockEnv.ENVIRONMENT = 'production'
    mockEnv.SUPER_ADMIN_EMAILS = undefined
    mockEnv.SUPER_ADMIN_DEV_MODE = undefined
    mockUser = { id: 'u1', email: 'root@example.com', role: 'superadmin' }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(200)
  })

  it('still returns 401 without an authenticated user even in production dev mode', async () => {
    mockEnv.ENVIRONMENT = 'production'
    mockUser = undefined as unknown as { id: string; email: string }

    const response = await app.handle(new Request('http://localhost:8787/api/admin/tenants'))

    expect(response.status).toBe(401)
  })
})
