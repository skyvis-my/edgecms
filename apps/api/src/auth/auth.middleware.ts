import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import type { Env } from '@/env'
import {
  type AuthAuditAction,
  classifyAuthAuditAction,
  cookieHeaderFromResponse,
  recordAuthAuditEvent,
} from '@/audit/audit-recorders'
import { createDb } from '@/database/db'
import { getRequestUrl } from '@/shared/utils/request-url'
import { type Auth, createAuthForEnv } from './auth'
import { getSessionForRequest, getSessionResponseHeaders } from './session-cache'
import { getCachedFastActor } from '@/tenants/tenant-cache'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { hasSuperAdminRole } from './super-admin'
import { isPrivilegedRoleClaim, resolveFreshGlobalRole } from './rbac'

/**
 * R16 P1 (MAIN parity): fresh-verify privileged claimed roles for derive
 * gates; failed/missing reads strip to viewer. No DB binding keeps claim.
 */
async function verifiedClaimedRole(userId: string, claimedRole: string): Promise<string> {
  if (!isPrivilegedRoleClaim(claimedRole)) return claimedRole
  const d1 = (env as unknown as Env).DB
  if (!d1) return claimedRole
  const fresh = await resolveFreshGlobalRole(createDb(d1), userId)
  return fresh ?? 'viewer'
}

export const handleBetterAuth = (request: Request) => {
  const typedEnv = env as unknown as Env
  const url = getRequestUrl(request)
  const baseURL = url.origin
  const auth = createAuthForEnv(typedEnv, baseURL)
  const pathname = url.pathname.startsWith('/api/auth')
    ? url.pathname
    : `/api/auth${url.pathname}`
  const fullUrl = new URL(`${pathname}${url.search}`, url.origin)
  const fullRequest = new Request(fullUrl.toString(), request)
  const auditAction = classifyAuthAuditAction(pathname, request.method)
  if (!auditAction) return auth.handler(fullRequest)
  return handleAuditedAuthRequest(auth, fullRequest, auditAction, pathname, typedEnv)
}

async function resolveSessionUserId(
  auth: Auth,
  headers: Headers
): Promise<string | null> {
  try {
    const session = await auth.api.getSession({ headers })
    return session?.user?.id ?? null
  } catch {
    return null
  }
}

async function userIdFromResponseBody(response: Response): Promise<string | null> {
  if (!response.headers.get('content-type')?.includes('application/json')) return null
  try {
    const body = (await response.clone().json()) as { user?: { id?: unknown } } | null
    return typeof body?.user?.id === 'string' ? body.user.id : null
  } catch {
    return null
  }
}

async function handleAuditedAuthRequest(
  auth: Auth,
  request: Request,
  action: AuthAuditAction,
  pathname: string,
  typedEnv: Env
): Promise<Response> {
  const signOutUserId =
    action === 'auth.sign_out' ? await resolveSessionUserId(auth, request.headers) : null
  const response: Response = await auth.handler(request)
  let userId = signOutUserId
  if (action !== 'auth.sign_out' && response.status < 400) {
    const cookie = cookieHeaderFromResponse(response)
    userId = cookie ? await resolveSessionUserId(auth, new Headers({ cookie })) : null
    userId ??= await userIdFromResponseBody(response)
  }
  await recordAuthAuditEvent({
    db: createDb(typedEnv.DB),
    env: typedEnv,
    action,
    pathname,
    response,
    userId,
  })
  return response
}

export const betterAuthPlugin = new Elysia({ name: 'better-auth' })
  // Propagate the cookie-cache refresh `set-cookie` queued by
  // getSessionForRequest (see session-cache.ts). Elysia appends array-valued
  // set-cookie headers as separate lines; existing cookies are preserved.
  .onAfterHandle(({ request, set }) => {
    const headers = getSessionResponseHeaders(request)
    if (!headers) return
    const cookies =
      typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : [headers.get('set-cookie')].filter((v): v is string => typeof v === 'string' && v.length > 0)
    if (cookies.length === 0) return
    const existing = set.headers['set-cookie']
    const prior = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing]
    set.headers['set-cookie'] = [...prior, ...cookies]
  })
  .macro({
    auth: {
      async derive({ status, request }) {
        const pathname = getRequestUrl(request).pathname
        if (pathname !== '/api/me' && pathname !== '/api/me/tenants') {
          const cached = getCachedFastActor(request)
          if (cached) {
            const fast = cached.actor
            const email = fast.actorEmail ?? ''
            const claimedRole = fast.isSuperAdminByToken
              ? 'super_admin'
              : (fast.actorRole ?? 'viewer')
            // R17 P1-03: super_admin claims verify even on tenant paths.
            const role =
              extractTenantSlug(pathname) === undefined || hasSuperAdminRole(claimedRole)
                ? await verifiedClaimedRole(fast.actorId, claimedRole)
                : claimedRole
            return {
              user: {
                id: fast.actorId,
                name: email || fast.actorId,
                email,
                emailVerified: fast.emailVerified === true,
                role,
              },
              session: {
                id: `fastpath:${fast.actorId}`,
                userId: fast.actorId,
                role,
              },
            }
          }
        }

        const typedEnv = env as unknown as Env
        const baseURL = getRequestUrl(request).origin
        const auth = createAuthForEnv(typedEnv, baseURL)

        const result = await getSessionForRequest(auth, request)

        if (!result) return status(401)

        // /api/me* is identity display on the session source of truth (the
        // fast path already exempts it); privilege gates on every other
        // route fresh-verify. Display carries no authority by itself.
        const sessionRole =
          pathname === '/api/me' || pathname.startsWith('/api/me/')
            ? typeof result.user.role === 'string'
              ? result.user.role
              : 'viewer'
            : await verifiedClaimedRole(
                result.user.id,
                typeof result.user.role === 'string' ? result.user.role : 'viewer'
              )
        if (sessionRole === result.user.role) {
          return {
            user: result.user,
            session: result.session,
          }
        }
        return {
          user: { ...result.user, role: sessionRole },
          session: { ...result.session, role: sessionRole },
        }
      },
    },
  })
