import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockRbacService = {
  getRolesForTenant: vi.fn(),
  getEffectivePermissions: vi.fn(),
  createCustomRole: vi.fn(),
  updateRole: vi.fn(),
  deleteCustomRole: vi.fn(),
}

vi.mock('cloudflare:workers', () => ({
  env: { DB: {} },
}))

vi.mock('@/database/db', () => ({
  createDb: () => ({}),
}))

// Global editor: passes `auth:true` but must be denied by the
// role-definition gate on every mutation route.
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'u1', role: 'editor' } }
      },
    },
  }),
}))

vi.mock('../../auth/rbac.service', () => ({
  rbacService: mockRbacService,
}))

// Cache-busted import: @/app (loaded by app/main tests) binds the real
// rbac.controller; a plain import would reuse that copy with real auth.
const { rbacController } = await import(`../../auth/rbac.controller?bypass=${Date.now()}`)
const { setCachedMembership } = await import('../../tenants/tenant-cache')

const mockTenantCtx = {
  tenant: {
    id: 'tenant-1',
    slug: 'tenant-1',
    name: 'Tenant 1',
    status: 'active',
    mediaUploadMaxBytes: 1000,
    mediaUploadMaxDimension: 1000,
    mediaAllowedMimeTypes: [],
  },
  resources: { mode: 'shared' as const },
}

describe('rbac role-definition gate (requireRoleAdminRole)', () => {
  const app = new Elysia().state('tenant', mockTenantCtx).use(rbacController)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('denies a global editor on POST /api/admin/roles before the service runs', async () => {
    const res = await app.handle(
      new Request('http://localhost/api/admin/roles', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'author', description: 'Author role' }),
      })
    )

    expect(res.status).toBe(403)
    const body = (await res.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('FORBIDDEN')
    expect(mockRbacService.createCustomRole).not.toHaveBeenCalled()
  })

  it('denies a global editor on PUT and DELETE role routes', async () => {
    const putRes = await app.handle(
      new Request('http://localhost/api/admin/roles/role-1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'renamed' }),
      })
    )
    expect(putRes.status).toBe(403)
    expect(mockRbacService.updateRole).not.toHaveBeenCalled()

    const deleteRes = await app.handle(
      new Request('http://localhost/api/admin/roles/role-1', { method: 'DELETE' })
    )
    expect(deleteRes.status).toBe(403)
    expect(mockRbacService.deleteCustomRole).not.toHaveBeenCalled()
  })

  it('still allows reads for editors (gate covers mutations only)', async () => {
    mockRbacService.getRolesForTenant.mockResolvedValueOnce({
      success: true,
      data: [{ id: 'role-1', name: 'editor' }],
    })

    const res = await app.handle(new Request('http://localhost/api/admin/roles'))
    expect(res.status).toBe(200)
  })

  it('allows a tenant owner (primed membership) through the gate', async () => {
    mockRbacService.createCustomRole.mockResolvedValueOnce({
      success: true,
      data: { id: 'role-new', name: 'author' },
    })

    const req = new Request('http://localhost/api/admin/roles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'author', description: 'Author role' }),
    })
    setCachedMembership(req, 'u1', 'tenant-1', Promise.resolve('owner'))

    const res = await app.handle(req)
    expect(res.status).toBe(201)
    expect(mockRbacService.createCustomRole).toHaveBeenCalled()
  })

  it('still denies a tenant editor (primed membership role editor)', async () => {
    const req = new Request('http://localhost/api/admin/roles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'author', description: 'Author role' }),
    })
    setCachedMembership(req, 'u1', 'tenant-1', Promise.resolve('editor'))

    const res = await app.handle(req)
    expect(res.status).toBe(403)
    expect(mockRbacService.createCustomRole).not.toHaveBeenCalled()
  })
})
