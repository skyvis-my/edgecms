import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { isSuperAdminUser, parseSuperAdminEmails } from '@/auth/super-admin'
import type { createDb } from '@/database/db'
import type { Env } from '@/env'
import { bumpAuthRevision, bumpPermissionRevision } from '@/auth/auth-revision'
import { withTenantBindings } from './with-tenant-bindings'
import { tenantsService } from './tenants.service'
import { toServiceResponse } from '@/shared/utils/service-response'
import { resolveHostPolicies, type ResolvedHostPolicies } from '@/host/host-policies'
import type { LimitEnforcer } from '@/host/limits'
import { createTenantEventPublisher, type TenantEventPublisher } from '@/host/tenant-events'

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

type SuperAdminDenial = {
  status: 401 | 403
  body: {
    success: false
    error: { code: 'UNAUTHORIZED' | 'FORBIDDEN'; message: string }
  }
}

function evaluateSuperAdmin(
  user: { email: string; role?: unknown } | undefined
): SuperAdminDenial | null {
  if (!user) {
    return {
      status: 401,
      body: { success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } },
    }
  }

  const workerEnv = env as unknown as Env
  if (isSuperAdminUser(user, workerEnv)) {
    return null
  }

  if (parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS).length === 0) {
    return {
      status: 403,
      body: {
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Super-admin access is not configured. Set SUPER_ADMIN_EMAILS.',
        },
      },
    }
  }

  return {
    status: 403,
    body: { success: false, error: { code: 'FORBIDDEN', message: 'Super-admin access required' } },
  }
}

export const superAdminRoute = {
  auth: true as const,
  beforeHandle({
    user,
    set,
  }: {
    user?: { email: string; role?: unknown }
    set: { status?: number | string | unknown }
  }) {
    const denial = evaluateSuperAdmin(user)
    if (denial) {
      set.status = denial.status
      return denial.body
    }
  },
}

export type TenantsControllerOptions = {
  host?: ResolvedHostPolicies
  events?: TenantEventPublisher
  limits?: LimitEnforcer
}

export function createTenantsController(options: TenantsControllerOptions = {}) {
  const host = options.host ?? resolveHostPolicies()
  const events = options.events ?? createTenantEventPublisher(host)

  return new Elysia({ prefix: '/api/admin/tenants' })
    .use(betterAuthPlugin)
    .use(withTenantBindings)

    .get('/', superAdminRoute, async ({ db, set }) => {
      const result = await tenantsService.findAll(db)
      return toServiceResponse(set, result)
    })

    .get('/:tenantSlug', {
      ...superAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
    }, async ({ db, params, set }) => {
      const result = await tenantsService.findByIdOrSlugWithUsers(db, params.tenantSlug)
      return toServiceResponse(set, result)
    })

    .post('/', {
      auth: true,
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
    }, async ({ db, body, set, user }) => {
      const superAdminDenial = evaluateSuperAdmin(user)
      if (superAdminDenial?.status === 401) {
        set.status = 401
        return superAdminDenial.body
      }
      const actor = {
        userId: user.id,
        email: user.email,
        isSuperAdmin: superAdminDenial === null,
        source: 'admin-api' as const,
      }
      const result = await tenantsService.createForActor(db, body, actor, host, {
        events,
        limits: options.limits,
      })
      return toServiceResponse(set, result, { successStatus: 201 })
    })

    .put('/:tenantSlug', {
      ...superAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1 })),
        slug: t.Optional(t.String({ minLength: 1 })),
        status: t.Optional(
          t.Union([
            t.Literal('pending'),
            t.Literal('active'),
            t.Literal('suspended'),
            t.Literal('disabled'),
            t.Literal('inactive'),
          ])
        ),
        localeCatalog: t.Optional(t.Array(t.String({ minLength: 1 }))),
        targetUrl: t.Optional(t.String({ minLength: 1 })),
        corsOrigin: t.Optional(t.String({ minLength: 1 })),
        mediaUploadMaxBytes: t.Optional(t.Number({ minimum: 1 })),
        mediaUploadMaxDimension: t.Optional(t.Number({ minimum: 1 })),
        mediaAllowedMimeTypes: t.Optional(t.Array(t.String({ minLength: 1 }))),
        requireMfa: t.Optional(t.Boolean()),
      }, { additionalProperties: false, minProperties: 1 } ),
    }, async ({ db, params, body, set, user }) => {
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
      const result = await tenantsService.update(db, resolved.tenantId, body, {
        events,
        actorId: user.id,
      })
      if (result.success && body.requireMfa !== undefined) {
        await bumpPermissionRevision((env as unknown as Env).CACHE, resolved.tenantId)
      }
      return toServiceResponse(set, result)
    })

    .delete('/:tenantSlug', {
      ...superAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
    }, async ({ db, params, set, user }) => {
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
      const result = await tenantsService.deleteById(db, resolved.tenantId, undefined, {
        events,
        actorId: user.id,
      })
      return toServiceResponse(set, result)
    })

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
}

// fallow-ignore-next-line unused-export
export const tenantsController = createTenantsController()
