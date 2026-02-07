import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createDb } from '@/database/db'
import type { Env } from '@/main'
import { hasTenantContext } from '@/tenants/tenant-context'
import { usersService } from './users.service'

export const usersController = new Elysia({ prefix: '/api/admin/users' }).use(betterAuthPlugin).get(
  '/',
  async (ctx) => {
    const db = createDb((env as unknown as Env).DB)
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const superAdminEmails = ((env as unknown as Env).SUPER_ADMIN_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)

    const users = await usersService.findAdminUsers(db, {
      tenantId: tenantCtx?.tenant.id,
      superAdminEmails,
    })

    return {
      success: true as const,
      data: users,
    }
  },
  { auth: true }
)
