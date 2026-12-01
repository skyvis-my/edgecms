import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import type { Env } from '@/env'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { systemService } from './system.service'

export const systemController = new Elysia({ prefix: '/api/admin/system' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .get('/stats', ({ db, tenantCtx }) => systemService.getStats(db, tenantCtx?.tenant.id))
  .get('/dashboard', { auth: true }, ({ db, tenantCtx }) =>
    systemService.getDashboardSummary(db, tenantCtx?.tenant.id)
  )
  .post('/sweep-schedules', { auth: true }, async ({ db, workerEnv, set, user, tenantCtx }) => {
    const env = workerEnv as unknown as Env
    const authUser = user as { role?: unknown; email?: unknown } | undefined
    // No `typeof email === 'string'` pre-check any more: the predicate rejects a
    // non-string address itself, and the subject helper keeps the verification
    // verdict attached to the address instead of letting one travel alone.
    const isSuperAdmin =
      hasSuperAdminRole(authUser?.role) ||
      isSuperAdminEmail(
        superAdminEmailSubject(authUser),
        parseSuperAdminEmails(env.SUPER_ADMIN_EMAILS)
      )
    const isAdmin = authUser?.role === 'admin'

    // Role gate: only admins may trigger the sweep. Without it, any
    // authenticated user could re-notify/cancel other tenants' intents.
    if (!isAdmin && !isSuperAdmin) {
      set.status = 403
      return createErrorEnvelope('FORBIDDEN', 'Admin role required to sweep schedule intents')
    }

    if (!env || !env.PUBLISH_SCHEDULER) {
      set.status = 500
      return { success: false as const, error: 'Scheduler binding unavailable' }
    }

    // Tenant scoping: tenant users sweep only their own tenant's intents;
    // super-admins without a tenant context may sweep all tenants.
    const tenantScope = tenantCtx ? tenantCtx.tenant.id : isSuperAdmin ? undefined : 'global'
    const result = await systemService.sweepSchedules(db, env, { tenantScope })
    return { success: true as const, data: result }
  })
