import { env } from 'cloudflare:workers'
import { Elysia, status } from 'elysia'
import type { FastPathActor } from '@/auth/access-token-guard'
import { createAuthForEnv } from '@/auth/auth'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { getSessionForRequest } from '@/auth/session-cache'
import { resolveFreshGlobalRole } from '@/auth/rbac'
import { isMfaVerifiedSession, MFA_REQUIRED_CODE, MFA_REQUIRED_MESSAGE } from '@/auth/mfa'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { getRequestUrl } from '@/shared/utils/request-url'
import type { TenantContext } from './tenant-context'
import { verifyTenantMembership } from './tenant-context'
import { extractTenantSlug, isValidTenantSlug } from './tenant-path'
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

function tenantUnavailableError() {
  return status(404, {
    success: false,
    error: { code: 'NOT_FOUND', message: 'Tenant not found' },
  })
}

function tenantStateError(_tenantSlug: string, _tenantStatus: string) {
  // R20 P3-02 (MAIN parity): one code for the whole inactive class.
  const code = 'FORBIDDEN'
  return status(403, {
    success: false,
    error: {
      code,
      // R18 P3-01 (MAIN parity): the slug is caller-supplied text and the
      // status is internal state; echoing either defeats message-based
      // error grouping and leaks tenant state to unauthenticated probes.
      message: 'Tenant is not available',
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

async function isSuperAdminSession(
  db: Database,
  session: { user: { id: string; email: string; emailVerified?: boolean }; session?: { role?: unknown } },
  superAdminEmails: string[]
): Promise<boolean> {
  const sessionUserRole = (session.user as { role?: unknown }).role
  const sessionPayloadRole = (session.session as { role?: unknown } | undefined)?.role
  // R17 P1-03/P3-01: role-claimed SA re-verified against fresh D1; the
  // verified-email grant is a proof and stands without a role read.
  if (
    isSuperAdminEmail(session.user.email, superAdminEmails, session.user.emailVerified === true)
  ) {
    return true
  }
  if (!hasSuperAdminRole(sessionUserRole) && !hasSuperAdminRole(sessionPayloadRole)) {
    return false
  }
  const fresh = await resolveFreshGlobalRole(db, session.user.id)
  return fresh !== undefined && hasSuperAdminRole(fresh)
}

async function isSuperAdminFastActor(
  db: Database,
  fast: FastPathActor,
  superAdminEmails: string[]
): Promise<boolean> {
  if (isSuperAdminEmail(fast.actorEmail, superAdminEmails, fast.emailVerified)) {
    return true
  }
  if (fast.isSuperAdminByToken !== true) return false
  // R17 P1-03: sa=1 token claim re-verified against fresh D1.
  const fresh = await resolveFreshGlobalRole(db, fast.actorId)
  return fresh !== undefined && hasSuperAdminRole(fresh)
}

export const tenantMiddleware = new Elysia({ name: 'tenant-middleware' })
  .use(betterAuthPlugin).derive('plugin', async ({ params, request }): Promise<{ tenant?: TenantContext }> => {
  const pathname = getRequestUrl(request).pathname
  const tenantSlug =
    (params as { tenantSlug?: string } | undefined)?.tenantSlug ??
    extractTenantSlug(pathname)

  if (!tenantSlug) {
    if (pathname.startsWith('/api/tenants/')) throw tenantUnavailableError()
    return {}
  }

  // R20 P2-02 (MAIN parity): a params-supplied slug outside the writer
  // grammar cannot exist; answer BEFORE any lookup so it allocates
  // nothing (no D1 read, no cache entry, no rate-limit scope) and is
  // indistinguishable from a missing tenant.
  if (!isValidTenantSlug(tenantSlug)) {
    throw tenantUnavailableError()
  }

  const db = createDb((env as unknown as Env).DB)

  const tenant = await resolveTenantRow(request, db, tenantSlug)

  if (!tenant) {
    throw status(404, {
      success: false,
      error: { code: 'NOT_FOUND', message: 'Tenant not found' },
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
    if (await isSuperAdminFastActor(db, fastActor, superAdminEmails)) {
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
  if (await isSuperAdminSession(db, session, parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS))) {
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
        message: 'User is not a member of this tenant',
      },
    })
  }
  return undefined
}
