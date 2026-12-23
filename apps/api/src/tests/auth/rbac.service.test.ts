import { describe, expect, it, vi, beforeEach } from 'bun:test'
import type { Database } from '@/database/db'

const mockRbacRepository = {
  findRolesByTenant: vi.fn(),
  findRoleById: vi.fn(),
  findRoleByTenantAndId: vi.fn(),
  findRoleByTenantAndName: vi.fn(),
  findPermissionsByRole: vi.fn(),
  createRole: vi.fn(),
  createPermission: vi.fn(),
  updateRole: vi.fn(),
  deleteRole: vi.fn(),
  countRoleAssignments: vi.fn(async () => 0),
  countCustomRoleAssignments: vi.fn(async () => 0),
  renameRoleAssignments: vi.fn(async () => {}),
  deletePermission: vi.fn(),
}
vi.mock('../../auth/rbac.repository', () => ({
  rbacRepository: mockRbacRepository,
}))

const { rbacService } = (await import(`../../auth/rbac.service`)) as any

describe('rbacService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('seedBuiltInRoles', () => {
    it('seeds four built-in roles with permissions when none exist', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)
      mockRbacRepository.createRole.mockImplementation(async (db, role) => ({
        ...role,
        id: `role-${role.name}`,
      }))
      mockRbacRepository.createPermission.mockResolvedValue({})

      await rbacService.seedBuiltInRoles({} as Database, 't1')

      expect(mockRbacRepository.createRole).toHaveBeenCalledTimes(4)
      expect(mockRbacRepository.createRole).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: expect.any(String),
          tenantId: 't1',
          name: 'viewer',
          description: 'Can read content only',
          isDefault: true,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        })
      )
      expect(mockRbacRepository.createRole).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: expect.any(String),
          tenantId: 't1',
          name: 'admin',
          description: 'Can manage all content and users',
          isDefault: false,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        })
      )
    })

    it('skips roles that already exist', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockImplementation(
        async (db, tenantId, name) => {
          if (name === 'viewer') {
            return { id: 'existing-viewer', name: 'viewer', tenantId }
          }
          return undefined
        }
      )
      mockRbacRepository.createRole.mockImplementation(async (db, role) => ({
        ...role,
        id: `role-${role.name}`,
      }))

      await rbacService.seedBuiltInRoles({} as Database, 't1')

      expect(mockRbacRepository.createRole).toHaveBeenCalledTimes(3)
      expect(mockRbacRepository.createRole).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: 'viewer' })
      )
    })

    it('seeds via a single db.batch when fresh and batch is supported', async () => {
      mockRbacRepository.findRolesByTenant.mockResolvedValue([])
      const batchedQueries: unknown[] = []
      const values = vi.fn((rows: unknown) => ({ rows }))
      const batchDb = {
        insert: vi.fn(() => ({ values })),
        batch: vi.fn(async (queries: unknown[]) => {
          batchedQueries.push(queries)
          return []
        }),
      }

      await rbacService.seedBuiltInRoles(batchDb as unknown as Database, 't1')

      expect(batchDb.batch).toHaveBeenCalledTimes(1)
      expect(mockRbacRepository.createRole).not.toHaveBeenCalled()
      const queries = batchedQueries[0] as Array<{ rows: unknown[] }>
      expect(queries).toHaveLength(2)
      if (!queries[0] || !queries[1]) throw new Error('expected two batched statements')
      expect(queries[0].rows).toHaveLength(4)
      expect((queries[1].rows as unknown[]).length).toBeGreaterThan(20)
    })

    it('returns early via batch path when all roles already exist', async () => {
      mockRbacRepository.findRolesByTenant.mockResolvedValue([
        { id: 'r1', name: 'viewer' },
        { id: 'r2', name: 'editor' },
        { id: 'r3', name: 'admin' },
        { id: 'r4', name: 'owner' },
      ])
      const batchDb = {
        insert: vi.fn(),
        batch: vi.fn(async () => []),
      }

      await rbacService.seedBuiltInRoles(batchDb as unknown as Database, 't1')

      expect(batchDb.batch).not.toHaveBeenCalled()
      expect(mockRbacRepository.createRole).not.toHaveBeenCalled()
    })
  })

  describe('getRolesForTenant', () => {
    it('returns roles with permission counts', async () => {
      const roles = [
        {
          id: 'r1',
          tenantId: 't1',
          name: 'admin',
          description: 'Admin role',
          isDefault: false,
          createdAt: '2026-03-01T00:00:00.000Z',
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
      ]
      const permissions = [
        { id: 'p1', roleId: 'r1', subject: 'collection:*', action: 'manage' },
        { id: 'p2', roleId: 'r1', subject: 'entry:*', action: 'manage' },
      ]

      mockRbacRepository.findRolesByTenant.mockResolvedValue(roles)
      mockRbacRepository.findPermissionsByRole.mockResolvedValue(permissions)

      const result = await rbacService.getRolesForTenant({} as Database, 't1')

      expect(result).toEqual({
        success: true,
        data: [
          {
            ...roles[0],
            permissionCount: 2,
          },
        ],
      })
    })

    it('returns empty array when no roles exist', async () => {
      mockRbacRepository.findRolesByTenant.mockResolvedValue([])

      const result = await rbacService.getRolesForTenant({} as Database, 't1')

      expect(result).toEqual({ success: true, data: [] })
    })
  })

  describe('getEffectivePermissions', () => {
    it('returns permissions for a role', async () => {
      const role = {
        id: 'r1',
        tenantId: 't1',
        name: 'custom-role',
        description: 'Custom',
        isDefault: false,
        createdAt: '2026-03-01T00:00:00.000Z',
        updatedAt: '2026-03-01T00:00:00.000Z',
      }
      const permissions = [
        { id: 'p1', roleId: 'r1', subject: 'collection:blog', action: 'update' },
        { id: 'p2', roleId: 'r1', subject: 'entry:*', action: 'read' },
      ]

      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(role)
      mockRbacRepository.findPermissionsByRole.mockResolvedValue(permissions)

      const result = await rbacService.getEffectivePermissions({} as Database, 't1', 'custom-role')

      expect(result.success).toBe(true)
      expect(result.data).toHaveLength(2)
      expect(result.data[0]).toMatchObject({ subject: 'collection:blog', action: 'update' })
      expect(result.data[1]).toMatchObject({ subject: 'entry:*', action: 'read' })
    })

    it('shares the cache across drizzle wrappers over the same D1 client (W4-02)', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({
        id: 'r-shared',
        tenantId: 't-shared',
        name: 'custom-role',
      })
      mockRbacRepository.findPermissionsByRole.mockResolvedValue([
        { id: 'p1', roleId: 'r-shared', subject: 'collection:blog', action: 'update' },
      ])
      const sharedClient = {}
      const dbA = { $client: sharedClient } as unknown as Database
      const dbB = { $client: sharedClient } as unknown as Database

      const first = await rbacService.getEffectivePermissions(dbA, 't-shared', 'custom-role')
      const second = await rbacService.getEffectivePermissions(dbB, 't-shared', 'custom-role')

      expect(first.success).toBe(true)
      expect(second.success).toBe(true)
      expect(mockRbacRepository.findRoleByTenantAndName).toHaveBeenCalledTimes(1)
      expect(mockRbacRepository.findPermissionsByRole).toHaveBeenCalledTimes(1)
    })

    it('does not share the cache across different D1 clients', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({
        id: 'r-split',
        tenantId: 't-split',
        name: 'custom-role',
      })
      mockRbacRepository.findPermissionsByRole.mockResolvedValue([])
      const dbA = { $client: {} } as unknown as Database
      const dbB = { $client: {} } as unknown as Database

      await rbacService.getEffectivePermissions(dbA, 't-split', 'custom-role')
      await rbacService.getEffectivePermissions(dbB, 't-split', 'custom-role')

      expect(mockRbacRepository.findRoleByTenantAndName).toHaveBeenCalledTimes(2)
    })

    it('returns error when role not found', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)

      const result = await rbacService.getEffectivePermissions({} as Database, 't1', 'missing')

      expect(result).toEqual({
        success: false,
        error: { code: 'NOT_FOUND', message: "Role 'missing' not found for tenant" },
      })
    })
  })

  describe('canPerformAction', () => {
    it('returns true when permission exists', async () => {
      const permissions = [
        { id: 'p1', roleId: 'r1', subject: 'collection:blog', action: 'update' },
      ]

      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1' })
      mockRbacRepository.findPermissionsByRole.mockResolvedValue(permissions)

      const result = await rbacService.canPerformAction(
        {} as Database,
        't1',
        'custom-role',
        'collection:blog',
        'update'
      )

      expect(result).toEqual({ success: true, data: true })
    })

    it('returns false when permission does not exist', async () => {
      const permissions = [
        { id: 'p1', roleId: 'r1', subject: 'collection:blog', action: 'read' },
      ]

      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1' })
      mockRbacRepository.findPermissionsByRole.mockResolvedValue(permissions)

      const result = await rbacService.canPerformAction(
        {} as Database,
        't1',
        'custom-role',
        'collection:blog',
        'delete'
      )

      expect(result).toEqual({ success: true, data: false })
    })

    it('matches wildcard subject collection:*', async () => {
      const permissions = [
        { id: 'p1', roleId: 'r1', subject: 'collection:*', action: 'read' },
      ]

      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1' })
      mockRbacRepository.findPermissionsByRole.mockResolvedValue(permissions)

      const result = await rbacService.canPerformAction(
        {} as Database,
        't1',
        'custom-role',
        'collection:blog',
        'read'
      )

      expect(result).toEqual({ success: true, data: true })
    })

    it('matches manage action wildcard', async () => {
      const permissions = [
        { id: 'p1', roleId: 'r1', subject: 'collection:*', action: 'manage' },
      ]

      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({ id: 'r1' })
      mockRbacRepository.findPermissionsByRole.mockResolvedValue(permissions)

      const result = await rbacService.canPerformAction(
        {} as Database,
        't1',
        'custom-role',
        'collection:blog',
        'delete'
      )

      expect(result).toEqual({ success: true, data: true })
    })
  })

  describe('createCustomRole', () => {
    it('creates a custom role with permissions', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)
      mockRbacRepository.createRole.mockImplementation(async (db, role) => ({
        ...role,
        id: 'new-role-id',
      }))
      mockRbacRepository.createPermission.mockResolvedValue({})

      const input = {
        name: 'content-editor',
        description: 'Can edit blog content',
        permissions: [
          { subject: 'collection:blog', action: 'read' },
          { subject: 'collection:blog', action: 'update' },
        ],
      }

      const result = await rbacService.createCustomRole({} as Database, 't1', input)

      expect(result.success).toBe(true)
      expect(mockRbacRepository.createRole).toHaveBeenCalledWith(expect.anything(), {
        id: expect.any(String),
        tenantId: 't1',
        name: 'content-editor',
        description: 'Can edit blog content',
        isDefault: false,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      })
      expect(mockRbacRepository.createPermission).toHaveBeenCalledTimes(2)
    })

    it('returns error when role name already exists', async () => {
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue({
        id: 'existing',
        name: 'content-editor',
        tenantId: 't1',
      })

      const result = await rbacService.createCustomRole({} as Database, 't1', {
        name: 'content-editor',
      })

      expect(result).toEqual({
        success: false,
        error: {
          code: 'CONFLICT',
          message: "Role 'content-editor' already exists for tenant",
        },
      })
    })
  })

  describe('deleteCustomRole', () => {
    it('deletes a custom role', async () => {
      mockRbacRepository.findRoleByTenantAndId.mockResolvedValue({
        id: 'r1',
        name: 'custom-role',
        tenantId: 't1',
      })
      mockRbacRepository.deleteRole.mockResolvedValue(true)

      const result = await rbacService.deleteCustomRole({} as Database, 't1', 'r1')

      expect(result).toEqual({ success: true, data: { id: 'r1' } })
      expect(mockRbacRepository.findRoleByTenantAndId).toHaveBeenCalledWith(
        expect.anything(),
        't1',
        'r1'
      )
      expect(mockRbacRepository.deleteRole).toHaveBeenCalledWith(expect.anything(), 't1', 'r1')
    })

    it('prevents deletion of built-in roles', async () => {
      mockRbacRepository.findRoleByTenantAndId.mockResolvedValue({
        id: 'r1',
        name: 'admin',
        tenantId: 't1',
      })

      const result = await rbacService.deleteCustomRole({} as Database, 't1', 'r1')

      expect(result).toEqual({
        success: false,
        error: { code: 'FORBIDDEN', message: "Cannot delete built-in role 'admin'" },
      })
    })

    it('returns error when role not found', async () => {
      mockRbacRepository.findRoleByTenantAndId.mockResolvedValue(undefined)

      const result = await rbacService.deleteCustomRole({} as Database, 't1', 'missing')

      expect(result).toEqual({
        success: false,
        error: { code: 'NOT_FOUND', message: "Role 'missing' not found" },
      })
    })
  })

  describe('updateRole', () => {
    it('updates a custom role', async () => {
      // R11 P2-106: rename path now pre-checks name collisions.
      mockRbacRepository.findRoleByTenantAndName.mockResolvedValue(undefined)
      mockRbacRepository.findRoleByTenantAndId.mockResolvedValue({
        id: 'r1',
        name: 'custom-role',
        tenantId: 't1',
      })
      mockRbacRepository.updateRole.mockResolvedValue({
        id: 'r1',
        name: 'updated-role',
        tenantId: 't1',
      })

      const result = await rbacService.updateRole({} as Database, 't1', 'r1', {
        name: 'updated-role',
      })

      expect(result).toEqual({
        success: true,
        data: { id: 'r1', name: 'updated-role', tenantId: 't1' },
      })
      expect(mockRbacRepository.updateRole).toHaveBeenCalledWith(
        expect.anything(),
        't1',
        'r1',
        expect.objectContaining({ name: 'updated-role' })
      )
    })

    it('prevents renaming built-in roles', async () => {
      mockRbacRepository.findRoleByTenantAndId.mockResolvedValue({
        id: 'r1',
        name: 'admin',
        tenantId: 't1',
      })

      const result = await rbacService.updateRole({} as Database, 't1', 'r1', {
        name: 'super-admin',
      })

      expect(result).toEqual({
        success: false,
        error: { code: 'FORBIDDEN', message: 'Cannot rename built-in roles' },
      })
    })
  })
})
