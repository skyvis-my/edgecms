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

/**
 * The tenant scope every route in this controller must agree on, in ONE place.
 *
 * `undefined` is a load-bearing value, not "no scope given": the summarizers in
 * `system.service.ts` apply their tenant predicate only `if (tenantId)`, so
 * `undefined` means "aggregate across ALL tenants". That is reserved for a
 * super-admin reading globally. A caller who is merely authenticated but has no
 * resolved tenant gets the `'global'` PARTITION instead — a truthy string, so all
 * three dashboard summarizers take their scoped branch, including
 * `assetsRepository.summarizeUsage` (the service maps its `undefined` input to
 * the explicit `'global'` partition; the repository itself is fail-closed).
 *
 * Hoisted because the previous shape duplicated this expression per route and one
 * of the three copies drifted: `/dashboard` passed `tenantCtx?.tenant.id` straight
 * through. This controller is mounted twice — globally and inside the tenant group
 * (`core-routes.ts`), and only the tenant mount runs `tenant.middleware.ts`, whose
 * scope comes from the URL path (`tenant-path-normalizer.ts`), never from a query
 * parameter or the `x-tenant` header. So a request to the global mount always
 * resolved `undefined`, and an undefined scope means "aggregate across all
 * tenants" here: content counts and webhook totals leaked to any non-super-admin.
 */
function resolveAdminTenantScope(input: {
  user: unknown
  workerEnv: Env | undefined
  tenantCtx: { tenant: { id: string } } | undefined
}): string | undefined {
  const authUser = input.user as { role?: unknown; email?: unknown } | undefined
  const isSuperAdmin =
    hasSuperAdminRole(authUser?.role) ||
    isSuperAdminEmail(
      superAdminEmailSubject(authUser),
      parseSuperAdminEmails(input.workerEnv?.SUPER_ADMIN_EMAILS)
    )
  return input.tenantCtx ? input.tenantCtx.tenant.id : isSuperAdmin ? undefined : 'global'
}

function isSuperAdminCaller(user: unknown, workerEnv: Env | undefined): boolean {
  const authUser = user as { role?: unknown; email?: unknown } | undefined
  return (
    hasSuperAdminRole(authUser?.role) ||
    isSuperAdminEmail(
      superAdminEmailSubject(authUser),
      parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS)
    )
  )
}

export const systemController = new Elysia({ prefix: '/api/admin/system' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .get('/stats', { auth: true }, ({ db, user, workerEnv, tenantCtx }) => {
    // Two guards, not one: `auth: true` keeps anonymous traffic out, and the
    // shared scope resolver below keeps an authenticated-but-unscoped caller out
    // of the cross-tenant aggregate.
    return systemService.getStats(
      db,
      resolveAdminTenantScope({ user, workerEnv: workerEnv as unknown as Env, tenantCtx })
    )
  })
  .get('/dashboard', { auth: true }, ({ db, user, workerEnv, tenantCtx }) =>
    systemService.getDashboardSummary(
      db,
      resolveAdminTenantScope({ user, workerEnv: workerEnv as unknown as Env, tenantCtx }),
      (workerEnv as unknown as Env).CACHE
    )
  )
  .post('/sweep-schedules', { auth: true }, async ({ db, workerEnv, set, user, tenantCtx }) => {
    const env = workerEnv as unknown as Env
    const isSuperAdmin = isSuperAdminCaller(user, env)
    const isAdmin = (user as { role?: unknown } | undefined)?.role === 'admin'

    // Role gate: only admins may trigger the sweep. Without it, any
    // authenticated user could re-notify/cancel other tenants' intents.
    if (!isAdmin && !isSuperAdmin) {
      set.status = 403
      return createErrorEnvelope('FORBIDDEN', 'Admin role required to sweep schedule intents')
    }

    if (!env || !env.PUBLISH_SCHEDULER) {
      set.status = 500
      return createErrorEnvelope('INTERNAL_ERROR', 'Scheduler binding unavailable')
    }

    // Tenant scoping comes from the same resolver as the read routes, so a sweep
    // can never be broader than the counts the same caller is allowed to see.
    const tenantScope = resolveAdminTenantScope({ user, workerEnv: env, tenantCtx })
    const result = await systemService.sweepSchedules(db, env, { tenantScope })
    return { success: true as const, data: result }
  })
