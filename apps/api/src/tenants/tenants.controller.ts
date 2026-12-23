import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { hasSuperAdminRole, isSuperAdminUser, parseSuperAdminEmails } from '@/auth/super-admin'
import type { createDb } from '@/database/db'
import type { Env } from '@/env'
import { bumpAuthRevision, bumpPermissionRevision } from '@/auth/auth-revision'
import { withTenantBindings } from './with-tenant-bindings'
import { tenantsService } from './tenants.service'
import { reclaimDeletedTenantAssets } from './tenant-reclamation'
import { logger } from '@/observability/logger'
import { tenantsRepository } from './tenants.repository'
import { usersRepository } from '@/users/users.repository'
import { resolveAuthPolicies } from '@/auth/auth-policies'
import { MAX_INVITE_TTL_HOURS, inviteSignUpPath, invitesService } from '@/invites/invites.service'
import { getRequestUrl } from '@/shared/utils/request-url'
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

async function evaluateSuperAdmin(
  db: ReturnType<typeof createDb>,
  user: { id?: unknown; email: string; emailVerified?: boolean | null; role?: unknown } | undefined
): Promise<SuperAdminDenial | null> {
  if (!user) {
    return {
      status: 401,
      body: { success: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } },
    }
  }

  const workerEnv = env as unknown as Env
  // Email/dev legs are verified proofs and need no fresh read; the role leg
  // must not trust the claimed (cookie-cached) role.
  const { id: _ignoredUserId, ...userWithoutRole } = user
  if (isSuperAdminUser({ ...userWithoutRole, role: undefined }, workerEnv)) {
    return null
  }
  if (hasSuperAdminRole(user.role)) {
    // R14 P1-2: fresh-verify the claimed super-admin role, fail closed.
    const userId = typeof user.id === 'string' ? user.id : undefined
    const freshRole = userId
      ? await usersRepository.findRoleById(db, userId).catch(() => undefined)
      : undefined
    if (freshRole && hasSuperAdminRole(freshRole)) {
      return null
    }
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
  async beforeHandle({
    user,
    set,
    db,
  }: {
    user?: { id?: unknown; email: string; emailVerified?: boolean | null; role?: unknown }
    set: { status?: number | string | unknown }
    db?: ReturnType<typeof createDb>
  }) {
    const denial = await evaluateSuperAdmin(db as ReturnType<typeof createDb>, user)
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

    // R16 P12 (MAIN parity): member-readable preview config
    // (targetUrl/corsOrigin ONLY) — the detail route above is
    // super-admin-only, which dead-ended editor previews.
    .get('/:tenantSlug/preview-origins', {
      auth: true,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
    }, async ({ db, user, params, set }) => {
      const resolved = await tenantsService.findByIdOrSlug(db, params.tenantSlug)
      if (!resolved.success) {
        return toServiceResponse(set, resolved)
      }
      const tenant = resolved.data
      const denial = await evaluateSuperAdmin(db, user)
      const isGlobalEditor = user.role === 'editor' || user.role === 'admin'
      const userId = typeof user.id === 'string' ? user.id : undefined
      const membershipRole =
        denial && !isGlobalEditor && userId
          ? await tenantsRepository
              .findMembershipRole(db, userId, tenant.slug)
              .catch(() => undefined)
          : undefined
      if (denial && !isGlobalEditor && !membershipRole) {
        set.status = 403
        return {
          success: false as const,
          error: {
            code: 'FORBIDDEN' as const,
            message: 'Preview origins require super-admin, global editor, or tenant membership',
          },
        }
      }
      return toServiceResponse(set, {
        success: true as const,
        data: { targetUrl: tenant.targetUrl ?? null, corsOrigin: tenant.corsOrigin ?? null },
      })
    })

    .post('/', {
      auth: true,
      body: t.Object({
        name: t.String({ minLength: 1 }),
        slug: t.String({ minLength: 1 }),
        localeCatalog: t.Optional(t.Array(t.String({ minLength: 1 }))),
        targetUrl: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
        corsOrigin: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
        mediaUploadMaxBytes: t.Optional(t.Number({ minimum: 1 })),
        mediaUploadMaxDimension: t.Optional(t.Number({ minimum: 1 })),
        mediaAllowedMimeTypes: t.Optional(t.Array(t.String({ minLength: 1 }))),
      }, { additionalProperties: false } ),
    }, async ({ db, body, set, user }) => {
      const superAdminDenial = await evaluateSuperAdmin(db, user)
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
        targetUrl: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
        corsOrigin: t.Optional(t.Union([t.String({ minLength: 1 }), t.Null()])),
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
      // R7 P1: reclaim the deleted tenant's asset footprint (GC enqueue +
      // edge purge). Best-effort — the delete already committed.
      if (result.success) {
        await reclaimDeletedTenantAssets(db, env as unknown as Env, {
          id: resolved.tenantId,
        }).catch((err) => {
          logger.warn('tenant_delete_reclamation_failed', {
            tenantId: resolved.tenantId,
            error: err instanceof Error ? err.message : String(err),
          })
          return null
        })
      }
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
      ...tenantMemberAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
      body: t.Object({
        userId: t.String({ minLength: 1 }),
        role: t.Union([
        t.Literal('owner'),
        t.Literal('admin'),
        t.Literal('editor'),
        t.Literal('member'),
        t.Literal('viewer'),
        // PE-234: custom tenant role names (service-verified via
        // resolveAssignableRole; unknown names fail there).
        t.String({ minLength: 1 }),
      ]),
      }, { additionalProperties: false } ),
    }, async (ctx) => {
      const { db, params, body, set } = ctx
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
const user = (
        ctx as unknown as {
          user?: { id: string; email?: string; role?: unknown; emailVerified?: unknown }
        }
      ).user
      const actorCanGrantOwner = user
        ? (hasSuperAdminRole(user.role) &&
            hasSuperAdminRole(
              await usersRepository.findRoleById(db, user.id).catch(() => undefined)
            )) ||
          isSuperAdminUser(
            { ...user, role: undefined, emailVerified: user.emailVerified === true },
            env as unknown as Env
          ) ||
          (await tenantsRepository
            .findMembershipRoleByTenantId(db, resolved.tenantId, user.id)
            .catch(() => undefined)) === 'owner'
        : false
      const result = await tenantsService.addUserToTenant(db, resolved.tenantId, body, {
        canGrantOwner: actorCanGrantOwner,
      })
      if (result.success) {
        await bumpAuthRevision((env as unknown as Env).CACHE, result.data.userId, resolved.tenantId)
      }
      return toServiceResponse(set, result, { successStatus: 201 })
    })

    // R41 PE-46/PE-96: tenant-scoped signup invite (SAAS parity). PUB
    // previously exposed invites only on the super-admin global route, so
    // workspace owners/admins could never invite from the tenant UI.
    .post('/:tenantSlug/invites', {
      ...tenantMemberAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
      body: t.Object({
        email: t.String({ format: 'email', maxLength: 320 }),
        role: t.Optional(
          t.Union([
        t.Literal('owner'),
        t.Literal('admin'),
        t.Literal('editor'),
        t.Literal('member'),
        t.Literal('viewer'),
        // PE-234: custom tenant role names (service-verified via
        // resolveAssignableRole; unknown names fail there).
        t.String({ minLength: 1 }),
      ])
        ),
        expiresInHours: t.Optional(t.Number({ minimum: 1, maximum: MAX_INVITE_TTL_HOURS })),
      }, { additionalProperties: false } ),
    }, async (ctx) => {
      const { db, params, body, set, request } = ctx
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
      const user = (
        ctx as unknown as {
          user?: { id: string; email?: string; role?: unknown; emailVerified?: unknown }
        }
      ).user
      // R36 P1-A parity: an owner-role invite grants ownership; only an
      // owner (or super-admin) may mint one. tenantMemberAdminRoute
      // already requires an owner/admin member (or super-admin).
      if ((body.role ?? 'member') === 'owner') {
        const actorCanGrantOwner = user
          ? (hasSuperAdminRole(user.role) &&
              hasSuperAdminRole(
                await usersRepository.findRoleById(db, user.id).catch(() => undefined)
              )) ||
            isSuperAdminUser(
              { ...user, role: undefined, emailVerified: user.emailVerified === true },
              env as unknown as Env
            ) ||
            (await tenantsRepository
              .findMembershipRoleByTenantId(db, resolved.tenantId, user.id)
              .catch(() => undefined)) === 'owner'
          : false
        if (!actorCanGrantOwner) {
          set.status = 403
          return {
            success: false as const,
            error: {
              code: 'FORBIDDEN' as const,
              message: 'Only a tenant owner or super-admin can invite an owner',
            },
          }
        }
      }
      const result = await invitesService.create(db, {
        email: body.email,
        tenantSlug: params.tenantSlug,
        tenantRole: body.role,
        expiresInHours: body.expiresInHours,
        createdBy: user?.id,
      })
      if (!result.success) return toServiceResponse(set, result)

      const workerEnv = env as unknown as Env
      const emailed = await invitesService.sendInviteEmail({
        sender: resolveAuthPolicies(workerEnv).emailSender,
        invite: result.data.invite,
        token: result.data.token,
        origin: workerEnv.BASE_URL?.replace(/\/$/, '') || getRequestUrl(request).origin,
      })

      set.status = 201
      return {
        success: true as const,
        data: { ...result.data, signUpPath: inviteSignUpPath(result.data.token), emailed },
      }
    })

    // R42 PE-147 (SAAS parity): tenant owners/admins list and revoke
    // pending invites for their workspace (same guard as the POST above).
    .get('/:tenantSlug/invites', {
      ...tenantMemberAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
      }),
    }, async (ctx) => {
      const { db, params, set } = ctx
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
      return toServiceResponse(set, await invitesService.listForTenant(db, resolved.tenantId))
    })

    .delete('/:tenantSlug/invites/:inviteId', {
      ...tenantMemberAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
        inviteId: t.String({ minLength: 1 }),
      }),
    }, async (ctx) => {
      const { db, params, set } = ctx
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
      return toServiceResponse(set, await invitesService.revoke(db, params.inviteId, resolved.tenantId))
    })

    .delete('/:tenantSlug/users/:userId', {
      ...tenantMemberAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
        userId: t.String({ minLength: 1 }),
      }),
    }, async (ctx) => {
      const { db, params, set } = ctx
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
const user = (
        ctx as unknown as {
          user?: { id: string; email?: string; role?: unknown; emailVerified?: unknown }
        }
      ).user
      const actorCanGrantOwner = user
        ? (hasSuperAdminRole(user.role) &&
            hasSuperAdminRole(
              await usersRepository.findRoleById(db, user.id).catch(() => undefined)
            )) ||
          isSuperAdminUser(
            { ...user, role: undefined, emailVerified: user.emailVerified === true },
            env as unknown as Env
          ) ||
          (await tenantsRepository
            .findMembershipRoleByTenantId(db, resolved.tenantId, user.id)
            .catch(() => undefined)) === 'owner'
        : false
      const result = await tenantsService.removeUserFromTenant(db, resolved.tenantId, params.userId, {
        canGrantOwner: actorCanGrantOwner,
      })
      if (result.success) {
        await bumpAuthRevision((env as unknown as Env).CACHE, params.userId, resolved.tenantId)
      }
      return toServiceResponse(set, result)
    })

    .put('/:tenantSlug/users/:userId', {
      ...tenantMemberAdminRoute,
      params: t.Object({
        tenantSlug: t.String({ minLength: 1 }),
        userId: t.String({ minLength: 1 }),
      }),
      body: t.Object({
        role: t.Union([
        t.Literal('owner'),
        t.Literal('admin'),
        t.Literal('editor'),
        t.Literal('member'),
        t.Literal('viewer'),
        // PE-234: custom tenant role names (service-verified via
        // resolveAssignableRole; unknown names fail there).
        t.String({ minLength: 1 }),
      ]),
      }, { additionalProperties: false } ),
    }, async (ctx) => {
      const { db, params, body, set } = ctx
      const resolved = await resolveTenantOr404(db, params.tenantSlug, set)
      if ('error' in resolved) return resolved.error
const user = (
        ctx as unknown as {
          user?: { id: string; email?: string; role?: unknown; emailVerified?: unknown }
        }
      ).user
      const actorCanGrantOwner = user
        ? (hasSuperAdminRole(user.role) &&
            hasSuperAdminRole(
              await usersRepository.findRoleById(db, user.id).catch(() => undefined)
            )) ||
          isSuperAdminUser(
            { ...user, role: undefined, emailVerified: user.emailVerified === true },
            env as unknown as Env
          ) ||
          (await tenantsRepository
            .findMembershipRoleByTenantId(db, resolved.tenantId, user.id)
            .catch(() => undefined)) === 'owner'
        : false
      const result = await tenantsService.updateUserRole(db, resolved.tenantId, params.userId, body.role, {
        canGrantOwner: actorCanGrantOwner,
      })
      if (result.success) {
        await bumpAuthRevision((env as unknown as Env).CACHE, params.userId, resolved.tenantId)
      }
      return toServiceResponse(set, result)
    })
}

// fallow-ignore-next-line unused-export

/**
 * R12 P1-5: tenant member mutations (add / role-edit / remove) also admit
 * the named tenant's owner/admin — the owner members UI calls these routes
 * and a super-admin-only gate 403s the very owner the tenant belongs to.
 * Super-admins keep passing via superAdminRoute (checked first); everyone
 * else must hold owner/admin membership in THAT tenant.
 */
const tenantMemberAdminRoute = {
  auth: true,
  async beforeHandle(ctx: {
    user?: { id: string; email: string; role?: unknown }
    set: { status?: number | string | unknown }
    db: ReturnType<typeof createDb>
    params?: { tenantSlug?: string }
  }) {
    const saResult = await superAdminRoute.beforeHandle(ctx)
    if (!saResult) return
    if (ctx.user?.id && ctx.params?.tenantSlug) {
      try {
        const tenantId = await resolveTenantId(ctx.db, ctx.params.tenantSlug)
        if (tenantId) {
          // R40 PE-17: targeted lookup — the 100-capped member list
          // silently dropped members of large tenants from this proof.
          const member = await tenantsRepository.findTenantUser(ctx.db, tenantId, ctx.user.id)
          if (member && (member.role === 'owner' || member.role === 'admin')) return
        }
      } catch {
        // Fall through to the super-admin denial below.
      }
    }
    return saResult
  },
}

export const tenantsController = createTenantsController()

/**
 * Caller's own tenant memberships (with membership role). Tenant-scoped
 * admin surfaces (e.g. the tenant users pre-gate) derive the caller's
 * tenant role from here because the tenant-detail route above is
 * super-admin-only — pure tenant owner/admins can never read it.
 */
export const myTenantsController = new Elysia()
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .get('/api/me/tenants', { auth: true }, async ({ db, user, set }) => {
    set.headers['Cache-Control'] = 'no-store'
    set.headers['CDN-Cache-Control'] = 'no-store'
    const userId = (user as { id?: string } | undefined)?.id
    if (!userId) {
      set.status = 401
      return {
        success: false as const,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
      }
    }
    // Trimmed membership projection (MAIN parity): never the full TenantRow.
    const data = await tenantsRepository.listMembershipsWithStatus(db, userId)
    return { success: true as const, data }
  })
