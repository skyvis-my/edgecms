import { env } from 'cloudflare:workers'
import { and, eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createDb } from '@/database/db'
import { tenantUsers, user } from '@/database/schema'
import type { Env } from '@/main'
import { hasTenantContext } from '@/tenants/tenant-context'

type AdminUser = {
  id: string
  firstName: string
  lastName: string
  username: string
  email: string
  phoneNumber: string
  status: 'active' | 'inactive' | 'invited' | 'suspended'
  role: 'superadmin' | 'admin' | 'editor' | 'viewer'
  createdAt: string
  updatedAt: string
}

function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length <= 1) {
    return { firstName: parts[0] ?? '', lastName: '' }
  }

  const [firstName, ...rest] = parts
  return {
    firstName: firstName ?? '',
    lastName: rest.join(' '),
  }
}

function toIsoDate(value: Date | string | number | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (typeof value === 'number') {
    return new Date(value).toISOString()
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return new Date(0).toISOString()
}

function mapRole(rawRole: string | null | undefined, isSuperAdmin: boolean): AdminUser['role'] {
  if (isSuperAdmin) return 'superadmin'
  if (rawRole === 'owner' || rawRole === 'admin') return 'admin'
  if (rawRole === 'member') return 'editor'
  return 'viewer'
}

export const usersController = new Elysia({ prefix: '/api/admin/users' }).use(betterAuthPlugin).get(
  '/',
  async (ctx) => {
    const db = createDb((env as unknown as Env).DB)
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const superAdminEmails = ((env as unknown as Env).SUPER_ADMIN_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)

    const rows = tenantCtx
      ? await db
          .select({
            id: user.id,
            name: user.name,
            email: user.email,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
            role: tenantUsers.role,
          })
          .from(user)
          .innerJoin(
            tenantUsers,
            and(eq(tenantUsers.userId, user.id), eq(tenantUsers.tenantId, tenantCtx.tenant.id))
          )
          .all()
      : await db
          .select({
            id: user.id,
            name: user.name,
            email: user.email,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt,
            role: tenantUsers.role,
          })
          .from(user)
          .leftJoin(tenantUsers, eq(tenantUsers.userId, user.id))
          .all()

    const seen = new Set<string>()
    const users: AdminUser[] = []

    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)

      const { firstName, lastName } = splitName(row.name)
      const isSuperAdmin = superAdminEmails.includes(row.email.toLowerCase())
      const username = row.email.includes('@') ? (row.email.split('@')[0] ?? row.email) : row.email

      users.push({
        id: row.id,
        firstName,
        lastName,
        username,
        email: row.email,
        phoneNumber: '',
        status: 'active',
        role: mapRole(row.role, isSuperAdmin),
        createdAt: toIsoDate(row.createdAt),
        updatedAt: toIsoDate(row.updatedAt),
      })
    }

    return {
      success: true as const,
      data: users,
    }
  },
  { auth: true }
)
