import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminAllowlistConfigured,
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import type { createDb } from '@/database/db'
import { isDevEnvironment, type Env } from '@/env'
import { bumpAuthRevision } from '@/auth/auth-revision'
import { withTenantBindings } from './with-tenant-bindings'
import { tenantsService } from './tenants.service'
import { toServiceResponse } from '@/shared/utils/service-response'

async function resolveTenantId(
  db: ReturnType<typeof createDb>,
  tenantSlug: string
): Promise<string | null> {
  const tenant = await tenantsService.findByIdOrSlug(db, tenantSlug)
  if (!tenant.success) {
    return null
  }
  return tenant.data.id
}

async function resolveTenantOr404(
  db: ReturnType<typeof createDb>,
  tenantSlug: string,
  set: { status?: number | string | unknown }
) {
  const tenantId = await resolveTenantId(db, tenantSlug)
  if (!tenantId) {
    set.status = 404
    return {
      error: {
        success: false as const,
        error: { code: 'NOT_FOUND' as const, message: `Tenant '${tenantSlug}' not found` },
      },
    }
  }
  return { tenantId }
}

/**
 * Super-admin authorization guard configuration.
 *
 * Checks either the authenticated user's superadmin role or email configured
 * in SUPER_ADMIN_EMAILS. If neither is present, access is denied.
 *
 * The email branch is NOT satisfied by the address alone: since
 * r6-e-f-superadmin-email it also requires `user.emailVerified === true`, so a
 * registration that never proved mailbox control cannot claim an allowlisted
 * owner's address and take over every tenant. `hasSuperAdminRole` (the other
 * branch) is unaffected by that requirement.
 *
 * SUPER_ADMIN_EMAILS being empty is a *misconfiguration* signal, not an
 * open door: SUPER_ADMIN_DEV_MODE only relaxes it inside a recognised
 * development environment (see `isDevEnvironment`). A deployed worker that
 * still carries the variable must not hand tenant create/delete and member
 * role grants to every authenticated viewer.
 */
const superAdminRoute = {
  auth: true,
  beforeHandle({
    user,
    set,
  }: {
    user?: { email: string; role?: unknown }
    set: { status?: number | string | unknown }
  }) {
    if (!user) {
      set.status = 401
      return {
        success: false as const,
        error: { code: 'UNAUTHORIZED' as const, message: 'Unauthorized' },
      }
    }

    const workerEnv = env as unknown as Env
    const superAdminEmails = parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS)
    const allowDevMode =
      workerEnv.SUPER_ADMIN_DEV_MODE === 'true' && isDevEnvironment(workerEnv)

    if (hasSuperAdminRole(user.role)) {
      return
    }

    // Fail closed unless dev mode is explicitly enabled inside a dev environment.
    // "Nothing configured" is a distinct answer from "you are not the admin": the
    // operator has to be told to set SUPER_ADMIN_EMAILS, so keep the branch.
    if (!hasSuperAdminAllowlistConfigured(superAdminEmails)) {
      if (allowDevMode) {
        return
      }
      set.status = 403
      return {
        success: false as const,
        error: {
          code: 'FORBIDDEN' as const,
          message: 'Super-admin access is not configured. Set SUPER_ADMIN_EMAILS.',
        },
      }
    }

    // Allowlisted AND verified: an unverified address no longer unlocks the
    // global tenant mounts (r6-e-f-superadmin-email).
    if (!isSuperAdminEmail(superAdminEmailSubject(user), superAdminEmails)) {
      set.status = 403
      return {
        success: false as const,
        error: { code: 'FORBIDDEN' as const, message: 'Super-admin access required' },
      }
    }
  },
}

/**
 * ElysiaJS controller for tenant CRUD endpoints.
 *
 * All routes are protected with super-admin guards and return responses
 * in the standard API envelope format.
 *
 * These endpoints provide global tenant management for super-admins.
 * Registered under `/api/admin/tenants` in the main app.
 */
export const tenantsController = new Elysia({ prefix: '/api/admin/tenants' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  /**
   * GET / — List all tenants.
   */
  .get('/', superAdminRoute, async ({ db, set }) => {
    const result = await tenantsService.findAll(db)
    return toServiceResponse(set, result)
  })

  /**
   * GET /:tenantSlug — Get a tenant by ID or slug with user details.
   */
  .get('/:tenantSlug', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
    }),
  }, async ({ db, params, set }) => {
    const result = await tenantsService.findByIdOrSlugWithUsers(db, params.tenantSlug)
    return toServiceResponse(set, result)
  })

  /**
   * POST / — Create a new tenant.
   */
  .post('/', {
    ...superAdminRoute,
    body: t.Object({
      name: t.String({ minLength: 1 }),
      slug: t.String({ minLength: 1 }),
      localeCatalog: t.Optional(t.Array(t.String({ minLength: 1 }))),
      targetUrl: t.Optional(t.String({ minLength: 1 })),
      corsOrigin: t.Optional(t.String({ minLength: 1 })),
      mediaUploadMaxBytes: t.Optional(t.Number({ minimum: 1 })),
      mediaUploadMaxDimension: t.Optional(t.Number({ minimum: 1 })),
      mediaAllowedMimeTypes: t.Optional(t.Array(t.String({ minLength: 1 }))),
    }, { additionalProperties: false } ),
  }, async ({ db, body, set }) => {
    const result = await tenantsService.create(db, body)
    return toServiceResponse(set, result, { successStatus: 201 })
  })

  /**
   * PUT /:tenantSlug — Update a tenant by ID or slug.
   */
  .put('/:tenantSlug', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
    }),
    body: t.Object({
      name: t.Optional(t.String({ minLength: 1 })),
      slug: t.Optional(t.String({ minLength: 1 })),
      status: t.Optional(
        t.Union([t.Literal('active'), t.Literal('inactive'), t.Literal('suspended')])
      ),
      localeCatalog: t.Optional(t.Array(t.String({ minLength: 1 }))),
      targetUrl: t.Optional(t.String({ minLength: 1 })),
      corsOrigin: t.Optional(t.String({ minLength: 1 })),
      mediaUploadMaxBytes: t.Optional(t.Number({ minimum: 1 })),
      mediaUploadMaxDimension: t.Optional(t.Number({ minimum: 1 })),
      mediaAllowedMimeTypes: t.Optional(t.Array(t.String({ minLength: 1 }))),
    }, { additionalProperties: false, minProperties: 1 } ),
  }, async ({ db, params, body, set }) => {
    const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
    if ('error' in resolved) return resolved.error
    const result = await tenantsService.update(db, resolved.tenantId, body)
    return toServiceResponse(set, result)
  })

  /**
   * DELETE /:tenantSlug — Delete a tenant by ID or slug.
   *
   * `kv`/`workerEnv` are handed to the service so the committed delete can purge
   * the tenant's CDN tags and bump its KV cache versions. The reclamation is
   * best-effort: it never changes this response (`tenant-reclamation.ts`), so the
   * contract stays 200 + `{ id }` on success and 404 when the row is missing.
   */
  .delete('/:tenantSlug', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
    }),
  }, async ({ db, kv, workerEnv, params, set }) => {
    const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
    if ('error' in resolved) return resolved.error
    const result = await tenantsService.deleteById(db, resolved.tenantId, undefined, {
      kv,
      env: workerEnv,
    })
    return toServiceResponse(set, result)
  })

  /**
   * GET /:tenantSlug/users — Get all users in a tenant.
   */
  .get('/:tenantSlug/users', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
    }),
  }, async ({ db, params, set }) => {
    const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
    if ('error' in resolved) return resolved.error
    const users = await tenantsService.findTenantUsersWithDetails(db, resolved.tenantId)
    return toServiceResponse(set, users)
  })

  /**
   * POST /:tenantSlug/users — Add a user to a tenant.
   */
  .post('/:tenantSlug/users', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
    }),
    body: t.Object({
      userId: t.String({ minLength: 1 }),
      role: t.Union([t.Literal('owner'), t.Literal('admin'), t.Literal('member')]),
    }, { additionalProperties: false } ),
  }, async ({ db, params, body, set }) => {
    const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
    if ('error' in resolved) return resolved.error
    const result = await tenantsService.addUserToTenant(db, resolved.tenantId, body)
    if (result.success) {
      await bumpAuthRevision((env as unknown as Env).CACHE, body.userId, resolved.tenantId)
    }
    return toServiceResponse(set, result, { successStatus: 201 })
  })

  /**
   * DELETE /:tenantSlug/users/:userId — Remove a user from a tenant.
   */
  .delete('/:tenantSlug/users/:userId', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
      userId: t.String({ minLength: 1 }),
    }),
  }, async ({ db, params, set }) => {
    const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
    if ('error' in resolved) return resolved.error
    const result = await tenantsService.removeUserFromTenant(db, resolved.tenantId, params.userId)
    if (result.success) {
      await bumpAuthRevision((env as unknown as Env).CACHE, params.userId, resolved.tenantId)
    }
    return toServiceResponse(set, result)
  })

  /**
   * PUT /:tenantSlug/users/:userId — Update a user's role in a tenant.
   */
  .put('/:tenantSlug/users/:userId', {
    ...superAdminRoute,
    params: t.Object({
      tenantSlug: t.String({ minLength: 1 }),
      userId: t.String({ minLength: 1 }),
    }),
    body: t.Object({
      role: t.Union([t.Literal('owner'), t.Literal('admin'), t.Literal('member')]),
    }, { additionalProperties: false } ),
  }, async ({ db, params, body, set }) => {
    const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
    if ('error' in resolved) return resolved.error
    const result = await tenantsService.updateUserRole(db, resolved.tenantId, params.userId, body.role)
    if (result.success) {
      await bumpAuthRevision((env as unknown as Env).CACHE, params.userId, resolved.tenantId)
    }
    return toServiceResponse(set, result)
  })
