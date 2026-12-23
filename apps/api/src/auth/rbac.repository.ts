import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { permissions, roles, tenantUsers } from '@/database/schema'

// fallow-ignore-next-line unused-type
export type RoleRow = typeof roles.$inferSelect

export type RoleInsert = typeof roles.$inferInsert

type PermissionRow = typeof permissions.$inferSelect

export type PermissionInsert = typeof permissions.$inferInsert

export type NewRole = RoleInsert

export type NewPermission = PermissionInsert

export const rbacRepository = {
  async findRolesByTenant(
    db: Database,
    tenantId: string,
    options: { limit?: number } = {}
  ): Promise<RoleRow[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 100))
    return await db
      .select()
      .from(roles)
      .where(eq(roles.tenantId, tenantId))
      .orderBy(roles.name)
      .limit(limit)
      .all()
  },

  async findRoleById(db: Database, roleId: string): Promise<RoleRow | undefined> {
    const rows = await db.select().from(roles).where(eq(roles.id, roleId)).limit(1)
    return rows[0]
  },

  async findRoleByTenantAndId(
    db: Database,
    tenantId: string,
    roleId: string
  ): Promise<RoleRow | undefined> {
    const rows = await db
      .select()
      .from(roles)
      .where(and(eq(roles.tenantId, tenantId), eq(roles.id, roleId)))
      .limit(1)
    return rows[0]
  },

  async findRoleByTenantAndName(
    db: Database,
    tenantId: string,
    name: string
  ): Promise<RoleRow | undefined> {
    const rows = await db
      .select()
      .from(roles)
      .where(and(eq(roles.tenantId, tenantId), eq(roles.name, name)))
      .limit(1)
    return rows[0]
  },

  async findPermissionsByRole(
    db: Database,
    roleId: string,
    options: { limit?: number } = {}
  ): Promise<PermissionRow[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 100))
    return await db
      .select()
      .from(permissions)
      .where(eq(permissions.roleId, roleId))
      .limit(limit)
      .all()
  },

  async findPermissionCountsByTenant(
    db: Database,
    tenantId: string
  ): Promise<Map<string, number>> {
    const rows = await db
      .select({
        roleId: permissions.roleId,
        count: sql<number>`count(*)`,
      })
      .from(permissions)
      .innerJoin(roles, eq(permissions.roleId, roles.id))
      .where(eq(roles.tenantId, tenantId))
      .groupBy(permissions.roleId)
      .all()

    const map = new Map<string, number>()
    for (const row of rows) {
      map.set(row.roleId, row.count)
    }
    return map
  },

  async createRole(db: Database, role: NewRole): Promise<RoleRow> {
    const rows = await db.insert(roles).values(role).returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create role: insert returned no rows')
    }
    return row
  },

  async createPermission(db: Database, permission: NewPermission): Promise<PermissionRow> {
    const rows = await db.insert(permissions).values(permission).returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create permission: insert returned no rows')
    }
    return row
  },

  async createPermissions(db: Database, perms: NewPermission[]): Promise<PermissionRow[]> {
    if (perms.length === 0) return []
    return await db.insert(permissions).values(perms).returning()
  },

  async updateRole(
    db: Database,
    tenantId: string,
    roleId: string,
    updates: Partial<Omit<RoleRow, 'id' | 'tenantId'>>
  ): Promise<RoleRow | undefined> {
    const rows = await db
      .update(roles)
      .set(updates)
      .where(and(eq(roles.tenantId, tenantId), eq(roles.id, roleId)))
      .returning()
    return rows[0]
  },


  /**
   * R15 P2-30: members assigned to a role BY NAME (tenant_users.role is
   * the name string). Rename must sweep them; delete must refuse while
   * assignments exist, or members silently lose their role.
   */
  async countRoleAssignments(
    db: Database,
    tenantId: string,
    roleName: string
  ): Promise<number> {
    const rows = await db
      .select({ count: sql<number>`count(*)` })
      .from(tenantUsers)
      .where(and(eq(tenantUsers.tenantId, tenantId), eq(tenantUsers.role, roleName)))
    return Number(rows[0]?.count ?? 0)
  },

  async renameRoleAssignments(
    db: Database,
    tenantId: string,
    oldName: string,
    newName: string
  ): Promise<void> {
    await db
      .update(tenantUsers)
      .set({ role: newName })
      .where(and(eq(tenantUsers.tenantId, tenantId), eq(tenantUsers.role, oldName)))
  },

  async deleteRole(db: Database, tenantId: string, roleId: string): Promise<boolean> {
    const rows = await db
      .delete(roles)
      .where(and(eq(roles.tenantId, tenantId), eq(roles.id, roleId)))
      .returning({ id: roles.id })
    return rows.length > 0
  },

  async deletePermission(db: Database, permissionId: string): Promise<boolean> {
    const rows = await db
      .delete(permissions)
      .where(eq(permissions.id, permissionId))
      .returning({ id: permissions.id })
    return rows.length > 0
  },
}
