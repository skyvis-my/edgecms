import { env } from 'cloudflare:workers'
import { Elysia, status } from 'elysia'
import type { FastPathActor } from '@/auth/access-token-guard'
import { createAuthForEnv } from '@/auth/auth'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { getSessionForRequest } from '@/auth/session-cache'
import { isMfaVerifiedSession, MFA_REQUIRED_CODE, MFA_REQUIRED_MESSAGE } from '@/auth/mfa'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { getRequestUrl } from '@/shared/utils/request-url'
import type { TenantContext } from './tenant-context'
import { verifyTenantMembership } from './tenant-context'
import { extractTenantSlug } from './tenant-path'
import { tenantsRepository, type TenantRow } from './tenants.repository'
import {
  getCachedTenant,
  setCachedTenant,
  getCachedMembership,
  setCachedMembership,
  getCachedFastActor,
} from './tenant-cache'

const TENANT_MFA_SCOPED_PATH = /^\/api\/tenants\/[^/]+\/api\/(?:admin|mcp)(?:\/|$)/

function assertTenantMfa(request: Request, tenantRequiresMfa: boolean, mfaVerified: boolean) {
  if (!tenantRequiresMfa || mfaVerified) return
  if (!TENANT_MFA_SCOPED_PATH.test(getRequestUrl(request).pathname)) return
  throw status(403, {
    success: false,
    error: { code: MFA_REQUIRED_CODE, message: MFA_REQUIRED_MESSAGE },
  })
}

export function isPublicReadRequest(method: string, pathname: string, tenantSlug: string): boolean {
  const prefix = `/api/tenants/${tenantSlug}`
  if (!pathname.startsWith(`${prefix}/`)) return false
  const rest = pathname.slice(prefix.length).replace(/^\/api(?=\/)/, '')
  const upper = method.toUpperCase()
  if (rest === '/graphql' || rest === '/graphql/') {
    return upper === 'GET' || upper === 'HEAD' || upper === 'POST'
  }
  if (rest.startsWith('/public/')) {
    if (rest.startsWith('/public/preview-token')) return false
    return upper === 'GET' || upper === 'HEAD'
  }
  return false
}

// fallow-ignore-next-line unused-export
export function tenantStateAccess(
  status: string,
  publicRead: boolean
): 'allow' | 'super-admin-only' {
  if (status === 'active') return 'allow'
  if (status === 'suspended' && publicRead) return 'allow'
  return 'super-admin-only'
}

function tenantStateError(tenantSlug: string, tenantStatus: string) {
  const code = tenantStatus === 'suspended' ? 'TENANT_SUSPENDED' : 'TENANT_UNAVAILABLE'
  return status(403, {
    success: false,
    error: {
      code,
      message: `Tenant '${tenantSlug}' is not active (status: ${tenantStatus})`,
    },
  })
}

function tenantContextPayload(tenant: TenantRow): TenantContext {
  return {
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
  }
}

function isSuperAdminSession(
  session: { user: { email: string; emailVerified?: boolean }; session?: { role?: unknown } },
  superAdminEmails: string[]
): boolean {
  const sessionUserRole = (session.user as { role?: unknown }).role
  const sessionPayloadRole = (session.session as { role?: unknown } | undefined)?.role
  return (
    hasSuperAdminRole(sessionUserRole) ||
    hasSuperAdminRole(sessionPayloadRole) ||
    isSuperAdminEmail(
      session.user.email,
      superAdminEmails,
      session.user.emailVerified === true
    )
  )
}

function isSuperAdminFastActor(fast: FastPathActor, superAdminEmails: string[]): boolean {
  return (
    fast.isSuperAdminByToken === true ||
    isSuperAdminEmail(fast.actorEmail, superAdminEmails, fast.emailVerified)
  )
}

export const tenantMiddleware = new Elysia({ name: 'tenant-middleware' })
  .use(betterAuthPlugin).derive('plugin', async ({ params, request }): Promise<{ tenant?: TenantContext }> => {
  const tenantSlug =
    (params as { tenantSlug?: string } | undefined)?.tenantSlug ??
    extractTenantSlug(getRequestUrl(request).pathname)

  if (!tenantSlug) {
    return {}
  }

  const db = createDb((env as unknown as Env).DB)

  const tenant = await resolveTenantRow(request, db, tenantSlug)

  if (!tenant) {
    throw status(404, {
      success: false,
      error: { code: 'NOT_FOUND', message: `Tenant '${tenantSlug}' not found` },
    })
  }

  const isPublicRead = isPublicReadRequest(
    request.method,
    getRequestUrl(request).pathname,
    tenantSlug
  )
  const superAdminOnly =
    tenantStateAccess(tenant.status, isPublicRead) === 'super-admin-only'

  if (isPublicRead && !superAdminOnly && tenant.status === 'active') {
    return { tenant: tenantContextPayload(tenant) }
  }

  const fastActor = matchesCachedFastActor(request, tenantSlug, tenant.id)
  if (fastActor) {
    assertTenantMfa(request, tenant.requireMfa === true, fastActor.mfaVerified === true)
    const superAdminEmails = parseSuperAdminEmails((env as unknown as Env).SUPER_ADMIN_EMAILS)
    if (isSuperAdminFastActor(fastActor, superAdminEmails)) {
      return { tenant: tenantContextPayload(tenant) }
    }
    if (superAdminOnly) throw tenantStateError(tenantSlug, tenant.status)
    const fastRole = fastActor.tenantRole ?? fastActor.customTenantRole
    if (fastRole) {
      const resolved = Promise.resolve(fastRole)
      setCachedMembership(request, fastActor.actorId, tenant.id, resolved)
      setCachedMembership(request, fastActor.actorId, tenantSlug, resolved)
      return { tenant: tenantContextPayload(tenant) }
    }
  }

  // Slug-reuse guard (W5-02): a fast-path token bound to a different tenant
  // id than the row currently owning this slug must not fall through to the
  // session path or the unauthenticated context return — the security plugin
  // grafts the token's tenant role, so both would mis-authorize.
  const mismatchedFast = getCachedFastActor(request)
  if (
    mismatchedFast &&
    mismatchedFast.tenantSlug === tenantSlug &&
    mismatchedFast.actor.tenantId &&
    mismatchedFast.actor.tenantId !== tenant.id &&
    mismatchedFast.actor.isSuperAdminByToken !== true
  ) {
    throw status(403, {
      success: false,
      error: { code: 'FORBIDDEN', message: 'Token tenant does not match this tenant' },
    })
  }

  const ctx = await resolveAuthenticatedTenantContext(
    request,
    db,
    tenant,
    tenantSlug,
    superAdminOnly
  )
  if (ctx) return { tenant: ctx }

  if (superAdminOnly) throw tenantStateError(tenantSlug, tenant.status)

  return { tenant: tenantContextPayload(tenant) }
})

async function resolveTenantRow(
  request: Request,
  db: Database,
  tenantSlug: string
): Promise<TenantRow | undefined> {
  let tenantPromise = getCachedTenant(request, tenantSlug)
  if (!tenantPromise) {
    tenantPromise = tenantsRepository.findBySlug(db, tenantSlug)
    setCachedTenant(request, tenantSlug, tenantPromise)
  }
  return tenantPromise
}

function matchesCachedFastActor(
  request: Request,
  tenantSlug: string,
  tenantId: string
): FastPathActor | undefined {
  const cachedFast = getCachedFastActor(request)
  if (
    !cachedFast ||
    cachedFast.tenantSlug !== tenantSlug ||
    !cachedFast.actor.tenantId ||
    cachedFast.actor.tenantId !== tenantId
  ) {
    return undefined
  }
  return cachedFast.actor
}

async function resolveAuthenticatedTenantContext(
  request: Request,
  db: Database,
  tenant: TenantRow,
  tenantSlug: string,
  superAdminOnly: boolean
): Promise<TenantContext | undefined> {
  // Anonymous requests (public tenant routes) have no session to resolve:
  // skip auth construction + getSession when no credential headers present.
  if (!request.headers.has('authorization') && !request.headers.has('cookie')) {
    return undefined
  }
  const typedEnv = env as unknown as Env
  const auth = createAuthForEnv(typedEnv, getRequestUrl(request).origin)
  const session = await getSessionForRequest(auth, request)
  if (!session?.user) return undefined

  assertTenantMfa(request, tenant.requireMfa === true, isMfaVerifiedSession(session))
  if (isSuperAdminSession(session, parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS))) {
    return tenantContextPayload(tenant)
  }

  if (superAdminOnly) throw tenantStateError(tenantSlug, tenant.status)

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
    throw status(403, {
      success: false,
      error: {
        code: 'FORBIDDEN',
        message: `User is not a member of tenant '${tenantSlug}'`,
      },
    })
  }
  return undefined
}
