import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
} from '@/auth/super-admin'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { tenantsService } from '@/tenants/tenants.service'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { usersService } from './users.service'

/**
 * Admin user listing with server-side tenant scoping (MAIN parity):
 * - Tenant routes fail closed (403) when tenant middleware resolved none.
 * - An explicit `?tenant=<slug>` that disagrees with the ambient tenant is
 *   rejected (403) instead of silently ignored — the admin sends the route
 *   slug, and ignoring it rendered another tenant's members under this
 *   slug's cache key.
 * - `?tenant=` on the global route is resolved + authorized (membership
 *   required, super-admins exempt); unknown/inactive tenants fail closed.
 */
export const usersController = new Elysia({ prefix: '/api/admin/users' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .get(
    '/',
    {
      auth: true,
      query: t.Object({
        tenant: t.Optional(t.String()),
        // R5 P2 #53: paging (clamped in usersService) — the admin listing
        // walks pages instead of silently truncating at 100 rows.
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
      }),
    },
    async ({ db, tenantCtx, workerEnv, user, query, params, set }) => {
      const superAdminEmails = parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS)
      const routeTenantSlug = (params as { tenantSlug?: string } | undefined)?.tenantSlug

      if (routeTenantSlug && !tenantCtx?.tenant) {
        set.status = 403
        return createErrorEnvelope('FORBIDDEN', 'Tenant context is required')
      }

      let tenantId = tenantCtx?.tenant.id
      const requestedTenant = query.tenant?.trim()

      if (requestedTenant) {
        if (tenantCtx?.tenant) {
          if (
            requestedTenant !== tenantCtx.tenant.slug &&
            requestedTenant !== tenantCtx.tenant.id
          ) {
            set.status = 403
            return createErrorEnvelope('FORBIDDEN', 'Tenant scope does not match the request tenant')
          }
        } else {
          const tenant = await tenantsService.findTenantBySlug(db, requestedTenant)
          if (!tenant) {
            set.status = 404
            return createErrorEnvelope('NOT_FOUND', 'Tenant not found')
          }
          if (tenant.status !== 'active') {
            set.status = 403
            return createErrorEnvelope('FORBIDDEN', 'Tenant is not available')
          }

          // PE-242: global admins exempt from membership leg (see MAIN).
          const isSuperAdmin =
            hasSuperAdminRole((user as { role?: unknown }).role) ||
            (user as { role?: unknown }).role === 'admin' ||
            isSuperAdminEmail(
              (user as { email?: string }).email,
              superAdminEmails,
              (user as { emailVerified?: boolean }).emailVerified
            )
          if (!isSuperAdmin) {
            const membership = await tenantsService.findTenantMembership(db, tenant.id, user.id)
            if (!membership) {
              set.status = 403
              return createErrorEnvelope(
                'FORBIDDEN',
                'User is not a member of the requested tenant'
              )
            }
          }

          tenantId = tenant.id
        }
      }

      const users = await usersService.findAdminUsers(db, {
        tenantId,
        superAdminEmails,
        page: query.page !== undefined ? Number(query.page) : undefined,
        perPage: query.perPage !== undefined ? Number(query.perPage) : undefined,
      })

      return {
        success: true as const,
        data: users,
      }
    }
  )
