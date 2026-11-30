import { describe, expect, it, vi, beforeEach } from 'bun:test'
import type { Database } from '@/database/db'
import type { BuiltInRoleName } from '../../auth/builtin-roles'

/**
 * r3b-rbac-subjects / defect 1 (MEDIUM): permission subjects were free-form
 * strings end to end, so a tenant could store a subject the authorization gate
 * ignores today and that becomes a live grant the moment code learns that name.
 * The allowlist must be DERIVED from the gate's own mapper, not invented.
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
const { authorizeApiRequest } = await import(`../../auth/authorization?bypass=${Date.now()}`)
const { BUILTIN_PERMISSIONS } = await import(`../../auth/builtin-roles?bypass=${Date.now()}`)

async function createWith(permission: { subject: string; action: string }) {
  mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)
  mockRbacRepository.createRole.mockImplementation(async (_db, role) => ({ ...role, id: 'r-new' }))
  mockRbacRepository.createPermissions.mockResolvedValue([])
  mockRbacRepository.createPermission.mockResolvedValue({})
  return await rbacService.createCustomRole({} as Database, 't1', {
    name: 'custom',
    permissions: [permission],
  })
}

describe('r3b: write-time subject allowlist', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects a subject the authorization gate does not consume', async () => {
    const result = await createWith({ subject: 'workflow:*', action: 'manage' })

    expect(result.success).toBe(false)
    if (result.success) throw new Error('unreachable')
    expect(result.error.code).toBe('VALIDATION')
    expect(mockRbacRepository.createRole).not.toHaveBeenCalled()
    expect(mockRbacRepository.createPermissions).not.toHaveBeenCalled()
    expect(mockRbacRepository.createPermission).not.toHaveBeenCalled()
  })

  it('rejects the gate identity subject TenantAdminApi', async () => {
    const result = await createWith({ subject: 'TenantAdminApi', action: 'manage' })

    expect(result.success).toBe(false)
    if (result.success) throw new Error('unreachable')
    expect(result.error.code).toBe('VALIDATION')
  })

  it.each(['GlobalAdminApi', 'GlobalAdminUsers', 'TenantAdminUsers', 'all'])(
    'rejects the gate identity subject %s',
    async (subject) => {
      const result = await createWith({ subject, action: 'manage' })

      expect(result.success).toBe(false)
      if (result.success) throw new Error('unreachable')
      expect(result.error.code).toBe('VALIDATION')
    }
  )

  it('rejects an action the authorization gate does not consume', async () => {
    const result = await createWith({ subject: 'entry:*', action: 'write' })

    expect(result.success).toBe(false)
    if (result.success) throw new Error('unreachable')
    expect(result.error.code).toBe('VALIDATION')
  })

  it('still accepts every subject and action the built-in seed rows store', async () => {
    // The cache-busted dynamic import above is typed `any`, which collapses
    // Object.values() to unknown[]; pin it to the module's exported contract.
    const seedPermissions: Record<BuiltInRoleName, Array<{ subject: string; action: string }>> =
      BUILTIN_PERMISSIONS
    const builtin = new Set<string>()
    for (const perms of Object.values(seedPermissions)) {
      for (const perm of perms) builtin.add(`${perm.subject}|${perm.action}`)
    }
    expect(builtin.size).toBeGreaterThan(0)

    for (const key of builtin) {
      const [subject, action] = key.split('|')
      const result = await createWith({ subject: subject!, action: action! })
      expect(`${subject}/${action}: ${result.success}`).toBe(`${subject}/${action}: true`)
    }
  })

  it('accepts the resource subjects the gate already consumes', async () => {
    for (const subject of ['collection:blog', 'entry:*', 'asset:*', 'user:*', 'settings:*', '*:*']) {
      const result = await createWith({ subject, action: 'read' })
      expect(`${subject}: ${result.success}`).toBe(`${subject}: true`)
    }
  })
})

describe('r3b: stored rows are never destroyed and unknown subjects fail closed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns legacy rows with unmapped or identity subjects unchanged', async () => {
    const legacy = [
      { id: 'p1', roleId: 'r1', subject: 'TenantAdminApi', action: 'manage', conditions: null },
      { id: 'p2', roleId: 'r1', subject: 'orders:*', action: 'manage', conditions: 'owner' },
    ]
    mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1', name: 'legacy' })
    mockRbacRepository.findPermissionsByRole.mockResolvedValue(legacy)

    const result = await rbacService.getEffectivePermissions({} as Database, 't1', 'legacy')

    expect(result.success).toBe(true)
    if (!result.success) throw new Error('unreachable')
    expect(result.data).toEqual(legacy.map((p) => ({ subject: p.subject, action: p.action, conditions: p.conditions })))
  })

  it.each([
    ['orders:*', 'manage'],
    ['workflow:approve', 'mutate'],
    ['collection', 'manage'],
  ])('a stored row for the unmapped subject %s fails closed at the gate', async (subject, action) => {
    const res = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/entries',
      method: 'POST',
      principal: { actorId: 'u1', tenantRole: 'viewer' },
      customPermissions: [{ subject, action }],
    })

    expect(res.allowed).toBe(false)
  })

  /**
   * Read-compatibility pin (NOT a goal): rows written before the allowlist are
   * still honoured by the gate, which is exactly why commands/engine.ts:336 must
   * stop trusting DB-mintable identity subjects (CROSS #1) and why the write path
   * now refuses new ones.
   */
  it('leaves a pre-existing TenantAdminApi row honoured by the gate (residual risk, see CROSS #1)', () => {
    const res = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/entries',
      method: 'POST',
      principal: { actorId: 'u1', tenantRole: 'viewer' },
      customPermissions: [{ subject: 'TenantAdminApi', action: 'manage' }],
    })

    expect(res.allowed).toBe(true)
  })
})
