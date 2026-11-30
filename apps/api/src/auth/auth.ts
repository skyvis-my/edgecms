import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { drizzle } from 'drizzle-orm/d1'
import * as schema from '@/database/schema'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'

/**
 * Shape of the `hooks.after` context this lane needs. Declared locally because
 * `@better-auth/core` (which owns the real type) is a transitive dependency and
 * is not importable from this workspace.
 */
type SessionRevocationContext = {
  path?: string
  body?: unknown
  context?: {
    session?: {
      user?: { id?: string }
      session?: { token?: string }
    }
    internalAdapter?: {
      listSessions?: (userId: string) => Promise<Array<{ token: string; expiresAt: Date }>>
      deleteSession?: (token: string) => Promise<void>
    }
  }
}

/**
 * better-auth only honours `revokeOtherSessions` when the CLIENT puts it in the
 * request body (dist/api/routes/update-user.mjs:160,174) — there is no
 * server-side option, and nothing in this repo or the admin SPA sends it. So a
 * password change left every other session live for the full 7-day expiry, which
 * is precisely the session a hijacker is holding. `options.hooks.after` in 1.7.7
 * is a single handler run after every endpoint, so the path test below is the
 * matcher.
 *
 * The caller's own session is preserved: the revocation uses the same internal
 * adapter primitives better-auth's own `/revoke-other-sessions` endpoint uses
 * (dist/api/routes/session.mjs:469-478), never raw SQL against the session table.
 */
async function revokeOtherSessionsAfterPasswordChange(
  rawContext: SessionRevocationContext
): Promise<void> {
  const path = typeof rawContext.path === 'string' ? rawContext.path : ''
  if (!path.endsWith('/change-password')) return

  const body = rawContext.body
  if (
    body &&
    typeof body === 'object' &&
    Boolean((body as { revokeOtherSessions?: unknown }).revokeOtherSessions)
  ) {
    // better-auth already deleted every session and minted a replacement for
    // this request; revoking again would kill that replacement and log the
    // victim out of the device they just used to secure the account.
    return
  }

  const ctx = rawContext.context
  const userId = ctx?.session?.user?.id
  const currentToken = ctx?.session?.session?.token
  if (!userId || !currentToken) return

  const listSessions = ctx?.internalAdapter?.listSessions
  const deleteSession = ctx?.internalAdapter?.deleteSession
  if (!listSessions || !deleteSession) {
    incrementMetric('change_password_session_revocation_failed_total', { reason: 'adapter_unavailable' })
    logger.warn('change_password_session_revocation_skipped', {
      detail: 'internal session adapter unavailable; other sessions stay live',
    })
    return
  }

  try {
    const now = Date.now()
    const others = (await listSessions(userId)).filter(
      (session) => new Date(session.expiresAt).getTime() > now && session.token !== currentToken
    )
    await Promise.all(others.map((session) => deleteSession(session.token)))
    logger.info('change_password_other_sessions_revoked', { revoked: others.length })
  } catch (error) {
    // The password itself is already rotated; failing the request would tell the
    // victim nothing useful and leave them on the old credential. Revocation
    // state is unknown from here, so it is logged and counted, not swallowed.
    incrementMetric('change_password_session_revocation_failed_total', { reason: 'adapter_error' })
    logger.warn('change_password_session_revocation_failed', {
      error: error instanceof Error ? error.message : String(error),
      detail: 'password rotated but other sessions may still be live',
    })
  }
}

/**
 * Creates a better-auth instance configured for the CMS Worker.
 *
 * This factory function accepts the D1 binding from the Cloudflare Worker
 * environment and returns a fully configured auth instance with:
 * - Email/password authentication
 * - Session management via D1-backed storage
 * - Drizzle ORM adapter with the auth schema
 *
 * The factory pattern is required because D1 bindings are only available
 * inside a request context on Cloudflare Workers. Each request creates a
 * fresh auth instance backed by the D1 binding from `env.DB`.
 *
 * @param d1 - The D1Database binding from the Worker environment
 * @param options - Additional configuration (secret, baseURL for production)
 *
 * @example
 * ```ts
 * import { createAuth } from '@/auth/auth'
 *
 * // In an ElysiaJS route handler:
 * const auth = createAuth(env.DB, {
 *   secret: env.BETTER_AUTH_SECRET,
 *   baseURL: 'https://cms.example.com',
 * })
 * ```
 */
const authCache = new WeakMap<object, Map<string, any>>()
const activeAuthMaps = new Set<Map<string, any>>()

function buildOptionsKey(options?: {
  secret?: string
  baseURL?: string
  allowDevOrigins?: boolean
  entra?: {
    clientId?: string
    clientSecret?: string
    tenantId?: string
  }
  google?: {
    clientId?: string
    clientSecret?: string
  }
}): string {
  return [
    options?.secret ?? '',
    options?.baseURL ?? '',
    options?.allowDevOrigins ? 'dev-origins' : 'prod-origins',
    options?.entra?.clientId ?? '',
    options?.entra?.clientSecret ?? '',
    options?.entra?.tenantId ?? '',
    options?.google?.clientId ?? '',
    options?.google?.clientSecret ?? '',
  ].join('::')
}

export function __resetAuthCacheForTests(): void {
  for (const map of activeAuthMaps) {
    map.clear()
  }
  activeAuthMaps.clear()
}

export function createAuth(
  d1: D1Database,
  options?: {
    secret?: string
    baseURL?: string
    allowDevOrigins?: boolean
    entra?: {
      clientId?: string
      clientSecret?: string
      tenantId?: string
    }
    google?: {
      clientId?: string
      clientSecret?: string
    }
  }
) {
  const secret = options?.secret?.trim()
  if (!secret || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be configured and at least 32 characters long')
  }

  const cacheKey = buildOptionsKey(options)
  if (typeof d1 === 'object' && d1 !== null) {
    const existing = authCache.get(d1)?.get(cacheKey)
    if (existing) {
      return existing
    }
  }

  const db = drizzle(d1, { schema })
  // Localhost origins are development conveniences. Trusting them unconditionally
  // lets any local process mint cross-site auth requests against staging and
  // production, so they are opt-in: callers pass isDevEnvironment(env).
  const devOrigins = options?.allowDevOrigins
    ? [
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        'http://localhost:4173',
        'http://127.0.0.1:4173',
        'http://localhost:8787',
        'http://127.0.0.1:8787',
      ]
    : []
  const trustedOrigins = Array.from(
    new Set(
      [options?.baseURL, ...devOrigins]
        .filter((origin): origin is string => Boolean(origin))
        .map((origin) => origin.replace(/\/$/, ''))
    )
  )

  const instance = betterAuth({
    basePath: '/api/auth',
    secret,
    baseURL: options?.baseURL,
    trustedOrigins,
    database: drizzleAdapter(db, {
      provider: 'sqlite',
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
      },
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      // Remediation has to actually remediate: without this, a password reset leaves
      // every existing session (including the one a hijacker is holding) live for its
      // full 7-day expiry. better-auth deleteUserSessions on the reset path.
      revokeSessionsOnPasswordReset: true,
    },
    user: {
      additionalFields: {
        role: {
          type: 'string',
          defaultValue: 'viewer',
          // Load-bearing: `hasSuperAdminRole` matches the raw column string, so a
          // client-settable role means anyone can self-mint superadmin at sign-up.
          // better-auth forces defaultValue on create and 400s it on update.
          input: false,
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh session every 24 hours
      cookieCache: {
        enabled: true,
        maxAge: 60 * 5, // 5 minutes
      },
    },
    hooks: {
      // runAfterHooks (dist/api/dispatch.mjs:129) dereferences `result.headers`,
      // so an after hook has to resolve an object; undefined crashes the request.
      after: async (ctx) => {
        await revokeOtherSessionsAfterPasswordChange(
          ctx as unknown as SessionRevocationContext
        )
        return {}
      },
    },
    advanced: {
      crossSubDomainCookies: {
        enabled: false,
      },
    },
    socialProviders: {
      ...(options?.entra?.clientId && options?.entra?.clientSecret
        ? {
            microsoft: {
              clientId: options.entra.clientId,
              clientSecret: options.entra.clientSecret,
              tenantId: options.entra.tenantId ?? 'common',
            },
          }
        : {}),
      ...(options?.google?.clientId && options?.google?.clientSecret
        ? {
            google: {
              clientId: options.google.clientId,
              clientSecret: options.google.clientSecret,
            },
          }
        : {}),
    },
  })

  if (typeof d1 === 'object' && d1 !== null) {
    let d1Map = authCache.get(d1)
    if (!d1Map) {
      d1Map = new Map()
      authCache.set(d1, d1Map)
      activeAuthMaps.add(d1Map)
    }
    d1Map.set(cacheKey, instance)
  }

  return instance
}

export { getSessionForRequest } from './session-cache'

/** The type of the auth instance returned by `createAuth`. */
export type Auth = ReturnType<typeof createAuth>
