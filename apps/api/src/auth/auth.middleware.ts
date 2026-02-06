import { Elysia } from 'elysia'
import { env } from 'cloudflare:workers'
import { createAuth } from './auth'
import type { Env } from '../main'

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
export const betterAuthPlugin = new Elysia({ name: 'better-auth' })
  .mount('/api/auth', (request) => {
    const typedEnv = env as unknown as Env
    const auth = createAuth(typedEnv.DB, {
      secret: typedEnv.BETTER_AUTH_SECRET,
    })
    // better-auth handler expects the full URL path starting from basePath.
    // When Elysia mounts at /api/auth, it strips that prefix from the request,
    // so we need to reconstruct the full URL for better-auth.
    const url = new URL(request.url)
    const fullUrl = new URL(`/api/auth${url.pathname}${url.search}`, url.origin)
    const fullRequest = new Request(fullUrl.toString(), request)
    return auth.handler(fullRequest)
  })
  .macro({
    auth: {
      async resolve({ status, request: { headers } }) {
        const typedEnv = env as unknown as Env
        const auth = createAuth(typedEnv.DB, {
          secret: typedEnv.BETTER_AUTH_SECRET,
        })

        const result = await auth.api.getSession({
          headers,
        })

        if (!result) return status(401)

        return {
          user: result.user,
          session: result.session,
        }
      },
    },
  })
