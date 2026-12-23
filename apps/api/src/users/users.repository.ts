import { and, count, eq, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { tenantUsers, user } from '@/database/schema'

type AdminUserListingRow = {
  id: string
  name: string
  email: string
  createdAt: Date | string | number | null
  updatedAt: Date | string | number | null
  globalRole: string | null
  tenantRole: string | null
  emailVerified: boolean | null
}

export const usersRepository = {
  async findForAdminListing(
    db: Database,
    tenantId?: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<AdminUserListingRow[]> {
    const limit = Math.min(100, Math.max(1, options.limit ?? 100))
    const offset = Math.max(0, Math.floor(options.offset ?? 0) || 0)
    const selection = {
      id: user.id,
      name: user.name,
      email: user.email,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      globalRole: user.role,
      tenantRole: tenantUsers.role,
      emailVerified: user.emailVerified,
    }

    if (tenantId) {
      return db
        .select(selection)
        .from(user)
        .innerJoin(
          tenantUsers,
          and(eq(tenantUsers.userId, user.id), eq(tenantUsers.tenantId, tenantId))
        )
        .orderBy(user.createdAt)
        .limit(limit)
        .offset(offset)
        .all()
    }

    // Global scope: do NOT join tenant_users — an unscoped join multiplies
    // rows per membership and attributes an arbitrary tenant's role. The
    // honest tenantRole in a global listing is NULL (MAIN parity).
    return db
      .select({ ...selection, tenantRole: sql<string | null>`NULL` })
      .from(user)
      .orderBy(user.createdAt)
      .limit(limit)
      .offset(offset)
      .all()
  },

  async findRoleById(db: Database, userId: string): Promise<string | undefined> {
    const rows = await db.select({ role: user.role }).from(user).where(eq(user.id, userId)).limit(1)
    return rows[0]?.role ?? undefined
  },

  async findFirstUserId(db: Database): Promise<string | undefined> {
    const rows = await db.select({ id: user.id }).from(user).orderBy(user.createdAt).limit(1)
    return rows[0]?.id ?? undefined
  },

  async hasAnyUser(db: Database): Promise<boolean> {
    const rows = await db.select({ id: user.id }).from(user).limit(1)
    return rows.length > 0
  },

  async countAll(db: Database): Promise<number> {
    const rows = await db.select({ value: count(user.id) }).from(user)
    const value = rows[0]?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  },

  // PE-245: hasAnyUser above is the LIMIT 1 probe used by signup-policy.
}
