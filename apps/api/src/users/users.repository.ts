import { and, count, countDistinct, eq, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { tenantUsers, user } from '@/database/schema'

export type AdminUserListingRow = {
  id: string
  name: string
  email: string
  /** Required by the SUPER_ADMIN_EMAILS grant; the column defaults to false. */
  emailVerified: boolean
  createdAt: Date | string | number | null
  updatedAt: Date | string | number | null
  globalRole: string | null
  tenantRole: string | null
}

export const usersRepository = {
  async findForAdminListing(
    db: Database,
    tenantId?: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<AdminUserListingRow[]> {
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 100) || 100))
    const offset = Math.max(0, Math.floor(options.offset ?? 0) || 0)
    const selection = {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      globalRole: user.role,
      tenantRole: tenantUsers.role,
    }

    // Fail closed: any defined tenantId (even an empty string) must scope the
    // listing via innerJoin; only an explicit undefined means global scope.
    if (tenantId !== undefined) {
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

    // Global scope (tenantId === undefined): do NOT join tenant_users at all.
    // An unscoped membership join multiplies rows per membership (silently
    // truncating the listing at the LIMIT window and letting one tenant's
    // users crowd out another tenant's) and attributes a tenantRole derived
    // from an arbitrary tenant. There is no single tenant context here, so
    // the honest tenantRole is NULL; visibility of all users is preserved.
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

  /**
   * Count the users the admin listing can page over. The scope predicate mirrors
   * findForAdminListing exactly: a defined tenantId innerJoins tenant_users on
   * that tenant, an undefined tenantId counts every user with no membership join.
   * `countDistinct(user.id)` keeps the total equal to the number of rows the
   * listing can return even if a membership row ever duplicated.
   */
  async countForAdminListing(db: Database, tenantId?: string): Promise<number> {
    const selection = { value: countDistinct(user.id) }
    const rows =
      tenantId !== undefined
        ? await db
            .select(selection)
            .from(user)
            .innerJoin(
              tenantUsers,
              and(eq(tenantUsers.userId, user.id), eq(tenantUsers.tenantId, tenantId))
            )
            .all()
        : await db.select(selection).from(user).all()

    const value = (rows as Array<{ value: unknown }>)[0]?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  },

  async findFirstUserId(db: Database): Promise<string | undefined> {
    const rows = await db.select({ id: user.id }).from(user).orderBy(user.createdAt).limit(1)
    return rows[0]?.id ?? undefined
  },

  async countAll(db: Database): Promise<number> {
    const rows = await db.select({ value: count(user.id) }).from(user)
    const value = rows[0]?.value
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  },

  /**
   * Existence probe for callers that only need "is the instance onboarded".
   * COUNT(*) aggregates the whole table on every hit, which is wasteful on an
   * unauthenticated endpoint; LIMIT 1 stops at the first row.
   */
  async hasAnyUser(db: Database): Promise<boolean> {
    const rows = await db.select({ id: user.id }).from(user).limit(1)
    return rows.length > 0
  },
}
