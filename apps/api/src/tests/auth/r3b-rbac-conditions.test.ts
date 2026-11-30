import { describe, expect, it, vi, beforeEach } from 'bun:test'
import type { Database } from '@/database/db'

/**
 * r3b-rbac-subjects / defect 2 (MEDIUM): `permissions.conditions` is a real column
 * (rbac.schema.ts:38) and is carried all the way to the CASL gate
 * (rbac.service.ts:191 -> DbPermission.conditions), but the gate passes only
 * action+subject to `can()` — so a row that says "only my own records" behaves as
 * unrestricted. Chosen resolution: refuse to store what the runtime cannot honour,
 * and make an unenforceable row grant nothing. Both directions fail CLOSED; an
 * evaluator that mis-parses a condition would fail OPEN.
 */

const mockRbacRepository = {
  findRolesByTenant: vi.fn(),
  findRoleByTenantAndName: vi.fn(),
  findRoleByTenantAndId: vi.fn(),
  findPermissionsByRole: vi.fn(),
  createRole: vi.fn(),
  createPermission: vi.fn(),
  createPermissions: vi.fn(),
}
vi.mock('../../auth/rbac.repository', () => ({ rbacRepository: mockRbacRepository }))

const { rbacService } = await import(`../../auth/rbac.service?bypass=${Date.now()}`)
const { authorizeApiRequest, createAuthorizationAbility } = await import(
  `../../auth/authorization?bypass=${Date.now()}`
)

describe('r3b: conditions are never silently ignored', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not let a conditional row grant at the tenant-admin gate', () => {
    const res = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/entries',
      method: 'POST',
      principal: { actorId: 'u1', tenantRole: 'viewer' },
      customPermissions: [
        { subject: 'TenantAdminApi', action: 'manage', conditions: '{"ownedBy":"self"}' },
      ],
    })

    expect(res.allowed).toBe(false)
  })

  it('does not let a conditional row grant in the ability builder either', () => {
    const ability = createAuthorizationAbility(
      { actorId: 'u1', actorRole: 'viewer', tenantRole: 'viewer' },
      [{ subject: 'TenantAdminApi', action: 'mutate', conditions: '{}' }]
    )

    expect(ability.can('mutate', 'TenantAdminApi')).toBe(false)
  })

  it('does not let a conditional row satisfy canPerformAction', async () => {
    mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1', name: 'r' })
    mockRbacRepository.findPermissionsByRole.mockResolvedValue([
      { id: 'p1', roleId: 'r1', subject: 'collection:blog', action: 'update', conditions: 'ownedBy=self' },
    ])

    const result = await rbacService.canPerformAction(
      {} as Database,
      't1',
      'r',
      'collection:blog',
      'update'
    )

    expect(result).toEqual({ success: true, data: false })
  })

  it('rejects a create request that carries conditions instead of storing a dead restriction', async () => {
    mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)
    mockRbacRepository.createRole.mockImplementation(async (_db, role) => ({ ...role, id: 'r-new' }))
    mockRbacRepository.createPermissions.mockResolvedValue([])

    const result = await rbacService.createCustomRole({} as Database, 't1', {
      name: 'custom',
      permissions: [
        { subject: 'entry:*', action: 'read', conditions: { ownedBy: 'self' } } as unknown as {
          subject: string
          action: string
        },
      ],
    })

    expect(result.success).toBe(false)
    if (result.success) throw new Error('unreachable')
    expect(result.error.code).toBe('VALIDATION')
    expect(mockRbacRepository.createRole).not.toHaveBeenCalled()
    expect(mockRbacRepository.createPermissions).not.toHaveBeenCalled()
  })

  it('still inserts NULL conditions for a plain grant and keeps them readable', async () => {
    mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)
    mockRbacRepository.createRole.mockImplementation(async (_db, role) => ({ ...role, id: 'r-new' }))
    mockRbacRepository.createPermissions.mockResolvedValue([])

    const result = await rbacService.createCustomRole({} as Database, 't1', {
      name: 'custom',
      permissions: [{ subject: 'entry:*', action: 'read' }],
    })

    expect(result.success).toBe(true)
    expect(mockRbacRepository.createPermissions).toHaveBeenCalledWith(
      expect.anything(),
      [expect.objectContaining({ subject: 'entry:*', action: 'read', conditions: null })]
    )
  })

  it('keeps a legacy row that already has conditions readable (no data destroyed)', async () => {
    mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1', name: 'r' })
    mockRbacRepository.findPermissionsByRole.mockResolvedValue([
      { id: 'p1', roleId: 'r1', subject: 'entry:*', action: 'read', conditions: '{"ownedBy":"self"}' },
    ])

    const result = await rbacService.getEffectivePermissions({} as Database, 't1', 'r')

    expect(result.success).toBe(true)
    if (!result.success) throw new Error('unreachable')
    expect(result.data).toEqual([
      { subject: 'entry:*', action: 'read', conditions: '{"ownedBy":"self"}' },
    ])
  })
})
