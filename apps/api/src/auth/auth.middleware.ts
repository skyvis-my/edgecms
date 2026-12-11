import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import type { Env } from '@/env'
import { getRequestUrl } from '@/shared/utils/request-url'
import { createAuthForEnv } from './auth'
import { getSessionForRequest, getSessionResponseHeaders } from './session-cache'
import { getCachedFastActor } from '@/tenants/tenant-cache'

/**
 * Elysia plugin that integrates better-auth with the CMS Worker.
 *
 * This plugin:
 * 1. Mounts better-auth's request handler at /api/auth/* to serve
 *    sign-up, sign-in, sign-out, and session endpoints.
 * 2. Provides an `auth` macro for route-level session validation.
 *    When `{ auth: true }` is set on a route, the macro resolves
 *    the current session and user from request headers and exposes
 *    them as `user` and `session` on the route context. If no valid
 *    session exists, a 401 response is returned automatically.
 *
 * @example
 * ```ts
 * import { betterAuthPlugin } from '@/auth/auth.middleware'
 *
 * const app = new Elysia()
 *   .use(betterAuthPlugin)
 *   .get('/api/protected', ({ user }) => ({ message: `Hello ${user.name}` }), {
 *     auth: true,
 *   })
 * ```
 */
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
  return auth.handler(fullRequest)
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
        // Stateless fast path: a verified FastPathActor cached on this Request
        // by the api-security guard synthesizes { user, session } with zero D1.
        // Self-service identity and membership reads always use the session.
        const pathname = getRequestUrl(request).pathname
        if (pathname !== '/api/me' && pathname !== '/api/me/tenants') {
          const cached = getCachedFastActor(request)
          if (cached) {
            const fast = cached.actor
            const email = fast.actorEmail ?? ''
            const role = fast.isSuperAdminByToken
              ? 'super_admin'
              : (fast.actorRole ?? 'viewer')
            return {
              user: {
                id: fast.actorId,
                name: email || fast.actorId,
                email,
                // Forwarded from the mint-stamped `ev` claim. Without this key the
                // synthesized user looked verified-unknown to every downstream
                // SUPER_ADMIN_EMAILS check, which (correctly) grants nothing — but
                // it also made a genuinely verified owner indistinguishable from
                // an attacker here. Strict boolean, never defaulted to true.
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

        return {
          user: result.user,
          session: result.session,
        }
      },
    },
  })
