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
} from './super-admin'
import { rbacService } from './rbac.service'
import { usersRepository } from '@/users/users.repository'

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
  db?: Database
  user?: { id?: unknown; email?: unknown; role?: unknown; emailVerified?: unknown }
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
  if (ROLE_ADMIN_GLOBAL_ROLES.has(role) || hasSuperAdminRole(role)) {
    // R13 P2: the claimed global role rides the 300s session-cookie cache;
    // a demoted admin keeps it until expiry. Verify fresh against D1 and
    // fail closed (fall through to the tenant/email legs) on any doubt.
    const claimedUserId = typeof user.id === 'string' ? user.id : undefined
    const freshRole =
      claimedUserId && ctx.db
        ? await usersRepository.findRoleById(ctx.db, claimedUserId).catch(() => undefined)
        : undefined
    if (freshRole && (ROLE_ADMIN_GLOBAL_ROLES.has(freshRole) || hasSuperAdminRole(freshRole))) return
  }

  const workerEnv = ctx.workerEnv
  if (workerEnv && isSuperAdminEmail(
      typeof user.email === 'string' ? user.email : undefined,
      parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS),
      user.emailVerified === true
    )) {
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
      // A rejected membership promise (transient D1 error) must deny 403,
      // not surface as a 500 from the role gate.
      const tenantRole = await cachedRole.catch(() => null)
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

  .get('/', { auth: true }, async ({ db, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    return toServiceResponse(set, await rbacService.getRolesForTenant(db, tenantCtx.tenant.id))
  })

  .get('/:roleId', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await findRoleWithPermissions(db, tenantCtx.tenant.id, params.roleId, set)
    if ('error' in result) return result.error
    return {
      success: true as const,
      data: { ...result.role, permissions: result.permissions },
    }
  })

  .post('/', {
    auth: true,
    beforeHandle: requireRoleAdminRole,
    body: t.Object({
      name: t.String({ minLength: 1, maxLength: 50 }),
      description: t.Optional(t.String({ maxLength: 255 })),
      permissions: t.Optional(
        t.Array(
          t.Object({
            subject: t.String({ minLength: 1 }),
            action: t.String({ minLength: 1 }),
          })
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

  .delete('/:roleId', { auth: true, beforeHandle: requireRoleAdminRole }, async ({ db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await rbacService.deleteCustomRole(db, tenantCtx.tenant.id, params.roleId)
    if (result.success) {
      await bumpPermissionRevision((env as unknown as Env).CACHE, tenantCtx.tenant.id)
    }
    return toServiceResponse(set, result, { defaultErrorStatus: 403 })
  })

  .get('/:roleId/permissions', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    if (!requireTenantContext(set, tenantCtx)) return TENANT_REQUIRED_ERROR
    const result = await findRoleWithPermissions(db, tenantCtx.tenant.id, params.roleId, set)
    if ('error' in result) return result.error
    return { success: true as const, data: result.permissions }
  })
