import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { bumpPermissionRevision } from '@/auth/auth-revision'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import type { Database } from '@/database/db'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'
import type { TenantContext } from '@/tenants/tenant-context'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { logger } from '@/observability/logger'
import { getCachedMembership } from '@/tenants/tenant-cache'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from './super-admin'
import { DB_ACTION_PATTERN, DB_SUBJECT_PATTERN } from './authorization'
import { rbacService } from './rbac.service'

function requireTenantContext(
  set: { status?: number | string | unknown },
  tenantCtx: TenantContext | undefined
): tenantCtx is TenantContext {
  if (!tenantCtx?.tenant) {
    set.status = 400
    return false
  }
  return true
}

const TENANT_REQUIRED_ERROR = {
  success: false as const,
  error: { code: 'BAD_REQUEST', message: 'Tenant context required' },
}

async function findRoleWithPermissions(
  db: Database,
  tenantId: string,
  roleId: string,
  set: { status?: number | string | unknown }
) {
  const rolesResult = await rbacService.getRolesForTenant(db, tenantId)
  if (!rolesResult.success) {
    set.status = 404
    return { error: { success: false as const, error: rolesResult.error } }
  }

  const foundRole = rolesResult.data.find((r) => r.id === roleId)
  if (!foundRole) {
    set.status = 404
    return {
      error: {
        success: false as const,
        error: { code: 'NOT_FOUND', message: `Role '${roleId}' not found` },
      },
    }
  }

  const permissionsResult = await rbacService.getEffectivePermissions(
    db,
    tenantId,
    foundRole.name
  )
  if (!permissionsResult.success) {
    set.status = 404
    return { error: { success: false as const, error: permissionsResult.error } }
  }

  return { role: foundRole, permissions: permissionsResult.data }
}

/**
 * ElysiaJS controller for RBAC admin endpoints.
 *
 * All routes are tenant-scoped under /api/tenants/:tenantSlug/api/admin/roles
 * and require tenant admin access.
 */
/** Global actor roles allowed to define/edit/delete tenant roles. */
const ROLE_ADMIN_GLOBAL_ROLES = new Set(['admin'])
/** Tenant membership roles allowed to administer role definitions. */
const ROLE_ADMIN_TENANT_ROLES = new Set(['owner', 'admin'])

/**
 * Role-definition gate for POST/PUT/DELETE on /roles: `auth:true` proves a
 * session and the plugin grants tenant editors `mutate TenantAdminApi`, which
 * would otherwise let a content-only editor create/delete custom roles and
 * bump the permission revision (role DEFINITION is admin surface even though
 * assignment is super-admin-only). Mirrors the assets destructive gate:
 * global admin (or a super-admin grant) anywhere, or tenant owner/admin on
 * tenant mounts. Editors are denied at every scope. Missing principal DENIES.
 */
async function requireRoleAdminRole(ctx: {
  user?: { id?: unknown; email?: unknown; role?: unknown }
  request: Request
  tenantCtx?: { tenant: { id: string; slug?: string } }
  workerEnv?: Env
  set: { status?: number | string | unknown }
}) {
  const { user, set } = ctx
  if (!user) {
    set.status = 403
    logger.warn('role_admin_missing_principal', {
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
    })
    return createErrorEnvelope(
      'FORBIDDEN',
      'Authenticated principal required to administer roles'
    )
  }

  const role = typeof user.role === 'string' ? user.role : ''
  if (ROLE_ADMIN_GLOBAL_ROLES.has(role) || hasSuperAdminRole(role)) return

  const workerEnv = ctx.workerEnv
  if (workerEnv && isSuperAdminEmail(superAdminEmailSubject(user), parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS))) {
    return
  }

  // Tenant-scoped mounts: fall back to the membership role already verified
  // and cached by tenant middleware for this request (zero extra D1 reads).
  const tenant = ctx.tenantCtx?.tenant
  const userId = typeof user.id === 'string' ? user.id : undefined
  if (tenant && userId) {
    const cachedRole =
      getCachedMembership(ctx.request, userId, tenant.id) ??
      (tenant.slug ? getCachedMembership(ctx.request, userId, tenant.slug) : undefined)
    if (cachedRole) {
      // A rejected membership-cache promise (transient D1 failure) must deny
      // 403 here, not throw 500 out of the gate (W5-01 P3).
      let tenantRole: string | null | undefined
      try {
        tenantRole = await cachedRole
      } catch {
        tenantRole = undefined
      }
      if (tenantRole && ROLE_ADMIN_TENANT_ROLES.has(tenantRole)) return
    }
  }

  set.status = 403
  return createErrorEnvelope(
    'FORBIDDEN',
    'Tenant owner or admin role required to administer roles'
  )
}

export const rbacController = new Elysia({ prefix: '/api/admin/roles' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  /**
   * GET / — List all roles for the current tenant.
   */
  .get('/', { auth: true }, async ({ db, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    return toServiceResponse(set, await rbacService.getRolesForTenant(db, tenantCtx.tenant.id))
  })

  /**
   * GET /:roleId — Get a role by ID with its permissions.
   */
  .get('/:roleId', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await findRoleWithPermissions(db, tenantCtx.tenant.id, params.roleId, set)
    if ('error' in result) return result.error
    return {
      success: true as const,
      data: { ...result.role, permissions: result.permissions },
    }
  })

  /**
   * POST / — Create a custom role.
   */
  .post('/', {
    auth: true,
    beforeHandle: requireRoleAdminRole,
    body: t.Object({
      name: t.String({ minLength: 1, maxLength: 50 }),
      description: t.Optional(t.String({ maxLength: 255 })),
      permissions: t.Optional(
        t.Array(
          t.Object(
            {
              // Vocabulary derived from the gate's own mapper (authorization.ts) —
              // not a hand-maintained list. Authoritative rejection happens in
              // rbacService.createCustomRole; this only surfaces it at the edge.
              subject: t.String({ minLength: 1, pattern: DB_SUBJECT_PATTERN }),
              action: t.String({ minLength: 1, pattern: DB_ACTION_PATTERN }),
            },
            // Elysia strips undeclared fields by default, which would turn a
            // client-sent `conditions` into a stored grant with the restriction
            // silently dropped. Refusing it keeps the contract honest.
            { additionalProperties: false }
          )
        )
      ),
    }, { additionalProperties: false } ),
  }, async ({ body, db, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await rbacService.createCustomRole(db, tenantCtx.tenant.id, body)
    if (result.success) {
      await bumpPermissionRevision((env as unknown as Env).CACHE, tenantCtx.tenant.id)
    }
    return toServiceResponse(set, result, { successStatus: 201 })
  })

  /**
   * PUT /:roleId — Update a role.
   */
  .put('/:roleId', {
    auth: true,
    beforeHandle: requireRoleAdminRole,
    body: t.Object({
      name: t.Optional(t.String({ minLength: 1, maxLength: 50 })),
      description: t.Optional(t.String({ maxLength: 255 })),
    }, { additionalProperties: false, minProperties: 1 } ),
  }, async ({ body, db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await rbacService.updateRole(db, tenantCtx.tenant.id, params.roleId, body)
    if (result.success) {
      await bumpPermissionRevision((env as unknown as Env).CACHE, tenantCtx.tenant.id)
    }
    return toServiceResponse(set, result)
  })

  /**
   * DELETE /:roleId — Delete a custom role.
   */
  .delete('/:roleId', { auth: true, beforeHandle: requireRoleAdminRole }, async ({ db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await rbacService.deleteCustomRole(db, tenantCtx.tenant.id, params.roleId)
    if (result.success) {
      await bumpPermissionRevision((env as unknown as Env).CACHE, tenantCtx.tenant.id)
    }
    return toServiceResponse(set, result, { defaultErrorStatus: 403 })
  })

  /**
   * GET /:roleId/permissions — List permissions for a role.
   */
  .get('/:roleId/permissions', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await findRoleWithPermissions(db, tenantCtx.tenant.id, params.roleId, set)
    if ('error' in result) return result.error
    return { success: true as const, data: result.permissions }
  })
