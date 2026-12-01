import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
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
 *   by the RBAC guard upstream. The global listing shows one row per user with
 *   no tenant role (roles are per-tenant; there is no single tenant context).
 * - Pagination: optional `?page`/`?perPage` (perPage <= 100, page*perPage <=
 *   10000, mirroring the entries/public listing caps). Default perPage 100
 *   preserves the historical single-window behavior; the rest of the listing
 *   is reachable via subsequent pages instead of being silently truncated.
 * - Response is additive: `{ success, data, pagination: { page, perPage,
 *   total, hasMore } }`. `total`/`hasMore` come from a tenant-scoped COUNT in
 *   users.service so clients can render a real page count; existing consumers
 *   that read only `data`/`pagination.page` are unaffected.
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
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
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
            // The slug is caller-supplied text and is deliberately not reflected:
            // it tells the requester nothing they did not already type, and it makes
            // every probe a distinct message string, which defeats message-based
            // error grouping in logs. Matches `tenant.middleware.ts`.
            return createErrorEnvelope('NOT_FOUND', 'Tenant not found')
          }
          if (tenant.status !== 'active') {
            set.status = 403
            return createErrorEnvelope('FORBIDDEN', 'Tenant is not available')
          }

          const isSuperAdmin =
            hasSuperAdminRole((user as { role?: unknown }).role) ||
            isSuperAdminEmail(superAdminEmailSubject(user), superAdminEmails)
          if (!isSuperAdmin) {
            const membership = await tenantsRepository.findTenantUser(db, tenant.id, user.id)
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

      const rawPage = query.page ? Number(query.page) : undefined
      const rawPerPage = query.perPage ? Number(query.perPage) : undefined
      const { users, page, perPage, total, hasMore } = await usersService.findAdminUsers(db, {
        tenantId,
        superAdminEmails,
        page: rawPage !== undefined && Number.isFinite(rawPage) ? Math.floor(rawPage) : undefined,
        perPage:
          rawPerPage !== undefined && Number.isFinite(rawPerPage)
            ? Math.floor(rawPerPage)
            : undefined,
      })

      return {
        success: true as const,
        data: users,
        pagination: { page, perPage, total, hasMore },
      }
    }
  )