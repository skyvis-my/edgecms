import { env } from 'cloudflare:workers'
import { Elysia, status } from 'elysia'
import { createAuthForEnv } from '@/auth/auth'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { getSessionForRequest } from '@/auth/session-cache'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { createDb } from '@/database/db'
import type { Env } from '@/env'
import { getRequestUrl } from '@/shared/utils/request-url'
import { extractTenantSlug, isValidTenantSlug } from './tenant-path'
import type { TenantContext } from './tenant-context'
import { verifyTenantMembership } from './tenant-context'
import { tenantsRepository } from './tenants.repository'
import {
  getCachedTenant,
  setCachedTenant,
  getCachedMembership,
  setCachedMembership,
  getCachedFastActor,
  getIsolateTenant,
  setIsolateTenant,
} from './tenant-cache'

/**
 * Tenant resolution middleware for ElysiaJS.
 *
 * This middleware extracts the tenant slug from the URL path, validates
 * the tenant exists and is active, and resolves tenant-specific resource
 * bindings (D1/KV/R2).
 *
 * Route pattern: `/api/tenants/:tenantSlug/*`
 *
 * Behavior:
 * - Extracts `tenantSlug` from path params
 * - Looks up tenant in the global database
 * - Returns 404 if tenant not found
 * - Returns 403 if tenant status is not 'active'
 * - Verifies authenticated users are members of the tenant
 * - Uses shared DB/KV/R2 infrastructure (tenant isolation via tenantId)
 * - Attaches `tenant` context to the request for downstream handlers
 *
 * NOTE: In the current phase, resource IDs are just metadata stored in the
 * database. Actual runtime binding resolution (connecting to provisioned
 * D1/KV/R2 resources) will be implemented when the provisioning service
 * (Task 6.3) is ready.
 */
/**
 * One indistinguishable body for every "this tenant is not usable" case that the
 * invalid/unknown split can produce. No slug, no id, no status is reflected.
 */
function tenantUnavailableError() {
  return {
    success: false,
    error: { code: 'NOT_FOUND', message: 'Tenant not found' },
  }
}

/**
 * Body for a tenant row that exists but is not serving. Kept at 403 so the
 * existing contract holds; the slug and the raw status are no longer echoed.
 */
function tenantInactiveError() {
  return {
    success: false,
    error: { code: 'FORBIDDEN', message: 'Tenant is not available' },
  }
}

export const tenantMiddleware = new Elysia({ name: 'tenant-middleware' })
  .use(betterAuthPlugin).derive('plugin', async ({ params, request }): Promise<{ tenant?: TenantContext }> => {
  // Route-level params schemas may remove the enclosing group's tenantSlug.
  const pathname = getRequestUrl(request).pathname
  const tenantSlug =
    (params as { tenantSlug?: string } | undefined)?.tenantSlug ?? extractTenantSlug(pathname)
  if (!tenantSlug) {
    if (pathname.startsWith('/api/tenants/')) throw status(404, tenantUnavailableError())
    return {}
  }

  // A slug outside the writer's grammar cannot exist in the table, so answer it
  // exactly like an unknown tenant and do it BEFORE any lookup: an invalid slug
  // must allocate nothing (no D1 read, no per-slug cache entry, no per-slug
  // rate-limit scope) and must not be distinguishable from a missing tenant.
  if (!isValidTenantSlug(tenantSlug)) {
    throw status(404, tenantUnavailableError())
  }

  // Get global database binding
  const db = createDb((env as unknown as Env).DB)

  // Lookup tenant by slug: isolate L1 (30s, positive-only) → per-request
  // cache → D1. Without the L1 this read ran on every tenant-scoped
  // request, including zero-D1 public cache hits.
  const dbBinding = (env as unknown as Env).DB as unknown as object
  let tenant = getIsolateTenant(dbBinding, tenantSlug)
  if (!tenant) {
    let tenantPromise = getCachedTenant(request, tenantSlug)
    if (!tenantPromise) {
      tenantPromise = tenantsRepository.findBySlug(db, tenantSlug)
      setCachedTenant(request, tenantSlug, tenantPromise)
    }
    tenant = await tenantPromise
    if (tenant) setIsolateTenant(dbBinding, tenantSlug, tenant)
  }

  // Tenant not found. The slug is deliberately not echoed: reflecting it would
  // make an invalid-grammar probe and a well-formed unknown one differ.
  if (!tenant) {
    throw status(404, tenantUnavailableError())
  }

  // Check tenant status
  if (tenant.status !== 'active') {
    throw status(403, tenantInactiveError())
  }

  // Verify tenant membership for authenticated users
  // Public routes (unauthenticated) skip this check
  const typedEnv = env as unknown as Env

  // Stateless fast path: api-security already verified this tenant membership
  // from token claims. Reuse it with zero D1 (no createAuth/getSession/verify).
  const cachedFast = getCachedFastActor(request)
  // Slug-reuse guard (W5-02): a fast-path token bound to a different tenant
  // id than the row currently owning this slug must not fall through to the
  // session path or the unauthenticated context return — the security plugin
  // grafts the token's tenant role, so both would mis-authorize.
  if (
    cachedFast &&
    cachedFast.tenantSlug === tenantSlug &&
    cachedFast.actor.tenantId &&
    cachedFast.actor.tenantId !== tenant.id &&
    cachedFast.actor.isSuperAdminByToken !== true
  ) {
    throw status(403, {
      success: false,
      error: { code: 'FORBIDDEN', message: 'Token tenant does not match this tenant' },
    })
  }
  if (
    cachedFast &&
    cachedFast.tenantSlug === tenantSlug &&
    cachedFast.actor.tenantId &&
    cachedFast.actor.tenantId === tenant.id
  ) {
    const fast = cachedFast.actor
    if (
      fast.isSuperAdminByToken ||
      isSuperAdminEmail(
        { email: fast.actorEmail, emailVerified: fast.emailVerified },
        parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
      )
    ) {
      return {
        tenant: {
          tenant: {
            id: tenant.id,
            slug: tenant.slug,
            name: tenant.name,
            status: tenant.status,
            mediaUploadMaxBytes: tenant.mediaUploadMaxBytes,
            mediaUploadMaxDimension: tenant.mediaUploadMaxDimension,
            mediaAllowedMimeTypes: tenant.mediaAllowedMimeTypes,
          },
          resources: {
            mode: 'shared',
          },
        },
      }
    }
    const fastRole = fast.tenantRole ?? fast.customTenantRole
    if (fastRole) {
      // Seed the per-request membership cache so downstream readers reuse it.
      const resolved = Promise.resolve(fastRole)
      setCachedMembership(request, fast.actorId, tenant.id, resolved)
      setCachedMembership(request, fast.actorId, tenantSlug, resolved)
      return {
        tenant: {
          tenant: {
            id: tenant.id,
            slug: tenant.slug,
            name: tenant.name,
            status: tenant.status,
            mediaUploadMaxBytes: tenant.mediaUploadMaxBytes,
            mediaUploadMaxDimension: tenant.mediaUploadMaxDimension,
            mediaAllowedMimeTypes: tenant.mediaAllowedMimeTypes,
          },
          resources: {
            mode: 'shared',
          },
        },
      }
    }
  }

  // Anonymous requests (public tenant routes) have no session to resolve:
  // skip auth construction + getSession entirely when no credential headers
  // are present (same presence check as app.ts hasAuthCredentials).
  const hasCredentials = request.headers.has('authorization') || request.headers.has('cookie')
  const session = hasCredentials
    ? await getSessionForRequest(
        createAuthForEnv(typedEnv, getRequestUrl(request).origin),
        request
      )
    : null

  if (session?.user) {
    const sessionUserRole = (session.user as { role?: unknown }).role
    const sessionPayloadRole = (session.session as { role?: unknown } | undefined)?.role
    const isSuperAdminByRole =
      hasSuperAdminRole(sessionUserRole) || hasSuperAdminRole(sessionPayloadRole)
    if (
      isSuperAdminByRole ||
      isSuperAdminEmail(
        {
          email: session.user.email,
          emailVerified: (session.user as { emailVerified?: unknown }).emailVerified,
        },
        parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
      )
    ) {
      return {
        tenant: {
          tenant: {
            id: tenant.id,
            slug: tenant.slug,
            name: tenant.name,
            status: tenant.status,
            mediaUploadMaxBytes: tenant.mediaUploadMaxBytes,
            mediaUploadMaxDimension: tenant.mediaUploadMaxDimension,
            mediaAllowedMimeTypes: tenant.mediaAllowedMimeTypes,
          },
          resources: {
            mode: 'shared',
          },
        },
      }
    }

    let rolePromise = getCachedMembership(request, session.user.id, tenant.id)
    if (!rolePromise) {
      rolePromise = getCachedMembership(request, session.user.id, tenantSlug)
    }
    if (!rolePromise) {
      rolePromise = verifyTenantMembership(db, session.user.id, tenant.id)
      setCachedMembership(request, session.user.id, tenant.id, rolePromise)
      setCachedMembership(request, session.user.id, tenantSlug, rolePromise)
    }
    const role = await rolePromise
    if (!role) {
      // The slug is deliberately NOT echoed. It is caller-supplied text, it adds
      // nothing the requester does not already know (they just typed it into a URL),
      // and reflecting it makes every probe a distinct message string, which defeats
      // message-based error grouping in logs and metrics.
      //
      // The 403-vs-404 STATUS distinction, by contrast, is intentional and must not
      // be "hardened" away: unknown/invalid slugs 404 in the block above, a
      // suspended tenant 403s with 'Tenant is not available', and an active tenant the
      // caller cannot see 403s here. Collapsing these would break the invite flow,
      // which relies on telling "does not exist" from "exists, you lack access".
      throw status(403, {
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'User is not a member of this tenant',
        },
      })
    }
  }

  // Attach tenant context to request
  return {
    tenant: {
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        status: tenant.status,
        mediaUploadMaxBytes: tenant.mediaUploadMaxBytes,
        mediaUploadMaxDimension: tenant.mediaUploadMaxDimension,
        mediaAllowedMimeTypes: tenant.mediaAllowedMimeTypes,
      },
      resources: {
        mode: 'shared',
      },
    },
  }
})
