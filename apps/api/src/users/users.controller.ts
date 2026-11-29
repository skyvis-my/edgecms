import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { usersService } from './users.service'

/**
 * Admin user listing.
 *
 * Mounted both globally (`/api/admin/users`, guarded by the API security
 * plugin's GlobalAdminUsers ability: super-admin or global admin role) and
 * under the tenant group (`/api/tenants/:tenantSlug/api/admin/users`, guarded
 * by tenant middleware membership + TenantAdminUsers ability).
 *
 * Tenant scoping is enforced server-side:
 * - Tenant routes use the middleware-resolved tenant context and fail closed
 *   (403) if it is missing.
 * - An explicit `?tenant=<slug>` scope on the global route is resolved and
 *   authorized here (membership required, super-admins exempt). Unknown or
 *   inactive tenants fail closed (404/403).
 * - No tenant scope = global listing, reserved for super-admins/global admins
 *   by the RBAC guard upstream.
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
      }),
    },
    async ({ db, tenantCtx, workerEnv, user, query, params, set }) => {
      const superAdminEmails = parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS)
      const routeTenantSlug = (params as { tenantSlug?: string } | undefined)?.tenantSlug

      // Fail closed: a tenant-scoped route must never fall back to a global
      // listing when the tenant middleware did not resolve a tenant context.
      if (routeTenantSlug && !tenantCtx?.tenant) {
        set.status = 403
        return createErrorEnvelope('FORBIDDEN', 'Tenant context is required')
      }

      let tenantId = tenantCtx?.tenant.id
      const requestedTenant = query.tenant?.trim()

      if (requestedTenant) {
        if (tenantCtx?.tenant) {
          // The middleware-resolved scope is authoritative; an explicit scope
          // that disagrees with it is rejected rather than silently ignored.
          if (
            requestedTenant !== tenantCtx.tenant.slug &&
            requestedTenant !== tenantCtx.tenant.id
          ) {
            set.status = 403
            return createErrorEnvelope('FORBIDDEN', 'Tenant scope does not match the request tenant')
          }
        } else {
          // Explicit tenant scope on the global route: resolve and authorize.
          const tenant = await tenantsRepository.findBySlug(db, requestedTenant)
          if (!tenant) {
            set.status = 404
            return createErrorEnvelope('NOT_FOUND', `Tenant '${requestedTenant}' not found`)
          }
          if (tenant.status !== 'active') {
            set.status = 403
            return createErrorEnvelope('FORBIDDEN', `Tenant '${requestedTenant}' is not active`)
          }

          const isSuperAdmin =
            hasSuperAdminRole((user as { role?: unknown }).role) ||
            isSuperAdminEmail(user.email, superAdminEmails)
          if (!isSuperAdmin) {
            const membership = await tenantsRepository.findTenantUser(db, tenant.id, user.id)
            if (!membership) {
              set.status = 403
              return createErrorEnvelope(
                'FORBIDDEN',
                `User is not a member of tenant '${requestedTenant}'`
              )
            }
          }

          tenantId = tenant.id
        }
      }

      const users = await usersService.findAdminUsers(db, {
        tenantId,
        superAdminEmails,
      })

      return {
        success: true as const,
        data: users,
      }
    }
  )