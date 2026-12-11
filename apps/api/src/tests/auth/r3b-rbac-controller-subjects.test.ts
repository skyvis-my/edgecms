import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

/**
 * r3b-rbac-subjects / defect 1 — the edge half: rbac.controller.ts used to accept
 * `subject: t.String({ minLength: 1 })`, i.e. any string, so the vocabulary only
 * existed in the caller's head.
 */

const mockRbacService = {
  getRolesForTenant: vi.fn(),
  getEffectivePermissions: vi.fn(),
  createCustomRole: vi.fn(),
  updateRole: vi.fn(),
  deleteCustomRole: vi.fn(),
}

vi.mock('cloudflare:workers', () => ({ env: { DB: {} } }))
vi.mock('@/database/db', () => ({ createDb: () => ({}) }))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: { derive() { return { user: { id: 'u1', role: 'admin' } } } },
  }),
}))
vi.mock('../../auth/rbac.service', () => ({ rbacService: mockRbacService }))

const { rbacController } = await import(`../../auth/rbac.controller?bypass=${Date.now()}`)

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

const app = new Elysia().state('tenant', mockTenantCtx).use(rbacController)

function postRole(permissions: unknown) {
  return app.handle(
    new Request('http://localhost/api/admin/roles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'custom', permissions }),
    })
  )
}

describe('r3b: POST /api/admin/roles subject vocabulary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['workflow:*', 'a subject the gate does not consume'],
    ['TenantAdminApi', 'a gate-reserved identity subject'],
    ['collection', 'a subject with no instance part'],
  ])('rejects %s (%s) before reaching the service', async (subject) => {
    const res = await postRole([{ subject, action: 'manage' }])

    expect(res.status).toBe(422)
    expect(mockRbacService.createCustomRole).not.toHaveBeenCalled()
  })

  it('rejects an action outside the granting vocabulary', async () => {
    const res = await postRole([{ subject: 'entry:*', action: 'write' }])

    expect(res.status).toBe(422)
    expect(mockRbacService.createCustomRole).not.toHaveBeenCalled()
  })

  it('refuses a permission object carrying conditions instead of stripping it', async () => {
    // Elysia strips undeclared body fields by default: without
    // additionalProperties:false this POST returned 201 and stored a plain grant
    // whose "own records only" restriction had vanished.
    const res = await postRole([
      { subject: 'entry:*', action: 'read', conditions: { ownedBy: 'self' } },
    ])

    expect(res.status).toBe(422)
    expect(mockRbacService.createCustomRole).not.toHaveBeenCalled()
  })

  it('passes a vocabulary-conformant grant through to the service', async () => {
    mockRbacService.createCustomRole.mockResolvedValueOnce({
      success: true,
      data: { id: 'role-new', name: 'custom' },
    })

    const res = await postRole([
      { subject: 'collection:blog', action: 'update' },
      { subject: '*:*', action: 'manage' },
    ])

    expect(res.status).toBe(201)
    expect(mockRbacService.createCustomRole).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      expect.objectContaining({
        permissions: [
          { subject: 'collection:blog', action: 'update' },
          { subject: '*:*', action: 'manage' },
        ],
      })
    )
  })
})
