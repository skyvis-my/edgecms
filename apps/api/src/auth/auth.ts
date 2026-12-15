import { betterAuth } from 'better-auth'
import { createAuthMiddleware } from 'better-auth/api'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { drizzle } from 'drizzle-orm/d1'
import { createDb } from '@/database/db'
import * as schema from '@/database/schema'
import { isDevEnvironment } from '@/env'
import {
  resolveAuthPolicies,
  type AuthEmailSender,
  type AuthPolicies,
} from './auth-policies'
import { enforceSignupPolicy, enforceSuperAdminEmailSignup } from './signup-policy'
import { parseSuperAdminEmails } from './super-admin'
import {
  PLACEHOLDER_AUTH_SECRET_MESSAGE,
  isPlaceholderAuthSecret,
} from '@/auth/secret-placeholders'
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
export async function revokeOtherSessionsAfterPasswordChange(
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
    // Degraded contract: the password is already rotated, but reporting
    // success while other (possibly hijacked) sessions stay live is false
    // assurance. Fail visibly instead; the victim signs in again with the
    // new password and can review sessions from a clean login.
    throw new Error(
      'Password session revocation unavailable: other sessions may still be live; sign in again with your new password'
    )
  }

  try {
    const now = Date.now()
    const others = (await listSessions(userId)).filter(
      (session) => new Date(session.expiresAt).getTime() > now && session.token !== currentToken
    )
    // Attempt every delete even when one fails, so a single bad row does
    // not strand the remaining revocations.
    const results = await Promise.allSettled(
      others.map((session) => deleteSession(session.token))
    )
    const failed = results.filter((result) => result.status === 'rejected')
    if (failed.length > 0) {
      throw new Error(`${failed.length} session delete(s) failed`)
    }
    logger.info('change_password_other_sessions_revoked', { revoked: others.length })
  } catch (error) {
    // The password itself is already rotated, so the caller must not be
    // told the change simply failed. But silent success is worse: a
    // hijacker's session would outlive the password change by days.
    // End the caller's own session too (forces re-login with the new
    // password on this device), then fail visibly with the degraded
    // contract above.
    incrementMetric('change_password_session_revocation_failed_total', { reason: 'adapter_error' })
    logger.warn('change_password_session_revocation_failed', {
      error: error instanceof Error ? error.message : String(error),
      detail: 'password rotated but other sessions may still be live',
    })
    try {
      await deleteSession(currentToken)
    } catch (ownError) {
      logger.warn('change_password_own_session_revoke_failed', {
        error: ownError instanceof Error ? ownError.message : String(ownError),
      })
    }
    throw new Error(
      'Password session revocation failed: other sessions may still be live; sign in again with your new password'
    )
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
const DEFAULT_POLICIES: AuthPolicies = { signupPolicy: 'open' }

const senderIds = new WeakMap<AuthEmailSender, number>()
let nextSenderId = 1

function senderKey(sender: AuthEmailSender | undefined): string {
  if (!sender) return ''
  let id = senderIds.get(sender)
  if (id === undefined) {
    id = nextSenderId++
    senderIds.set(sender, id)
  }
  return String(id)
}

let authCache = new WeakMap<object, Map<string, any>>()
const authTables = {
  user: schema.user,
  session: schema.session,
  account: schema.account,
  verification: schema.verification,
}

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
  policies?: AuthPolicies
  superAdminEmails?: string[]
}): string {
  const policies = options?.policies ?? DEFAULT_POLICIES
  return [
    options?.secret ?? '',
    options?.baseURL ?? '',
    options?.allowDevOrigins ? 'dev-origins' : 'prod-origins',
    options?.entra?.clientId ?? '',
    options?.entra?.clientSecret ?? '',
    options?.entra?.tenantId ?? '',
    options?.google?.clientId ?? '',
    options?.google?.clientSecret ?? '',
    policies.signupPolicy,
    senderKey(policies.emailSender),
    (options?.superAdminEmails ?? []).join(','),
  ].join('::')
}

export function __resetAuthCacheForTests(): void {
  authCache = new WeakMap()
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
    policies?: AuthPolicies
    superAdminEmails?: string[]
  }
) {
  const secret = options?.secret?.trim()
  if (!secret || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be configured and at least 32 characters long')
  }
  if (isPlaceholderAuthSecret(secret)) {
    throw new Error(`BETTER_AUTH_SECRET ${PLACEHOLDER_AUTH_SECRET_MESSAGE}`)
  }

  const cacheKey = buildOptionsKey(options)
  if (typeof d1 === 'object' && d1 !== null) {
    const existing = authCache.get(d1)?.get(cacheKey)
    if (existing) {
      return existing
    }
  }

  const db = drizzle(d1, { schema: authTables })
  const gateDb = createDb(d1)
  const policies = options?.policies ?? DEFAULT_POLICIES
  const emailSender = policies.emailSender
  const superAdminEmails = options?.superAdminEmails ?? []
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
      schema: authTables,
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      requireEmailVerification: Boolean(emailSender),
      // Remediation has to actually remediate: without this, a password reset leaves
      // every existing session (including the one a hijacker is holding) live for its
      // full 7-day expiry. better-auth deleteUserSessions on the reset path.
      revokeSessionsOnPasswordReset: true,
    },
    ...(emailSender
      ? {
          emailVerification: {
            sendOnSignUp: true,
            sendOnSignIn: true,
            autoSignInAfterVerification: false,
            async sendVerificationEmail({ user, url }: { user: { email: string }; url: string }) {
              await emailSender.send({
                to: user.email,
                subject: 'Verify your email address',
                text: `Open this link to verify your email address and sign in:\n\n${url}\n\nIf you did not create an account, ignore this email.`,
              })
            },
          },
        }
      : {}),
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
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-up/email') return
        const emailRaw = (ctx.body as { email?: unknown } | undefined)?.email
        const email = typeof emailRaw === 'string' ? emailRaw : ''
        enforceSuperAdminEmailSignup({
          email,
          superAdminEmails,
          emailVerified: false,
          verificationEnforced: Boolean(emailSender),
        })
        await enforceSignupPolicy(gateDb, {
          policy: policies.signupPolicy,
          email,
        })
      }),
      // runAfterHooks (dist/api/dispatch.mjs:129) dereferences `result.headers`,
      // so an after hook has to resolve an object; undefined crashes the request.
      after: async (ctx) => {
        await revokeOtherSessionsAfterPasswordChange(
          ctx as unknown as SessionRevocationContext
        )
        return {}
      },
    },
    databaseHooks: {
      user: {
        create: {
          async before(newUser) {
            enforceSuperAdminEmailSignup({
              email: newUser.email,
              superAdminEmails,
              emailVerified: newUser.emailVerified === true,
              verificationEnforced: Boolean(emailSender),
            })
            await enforceSignupPolicy(gateDb, {
              policy: policies.signupPolicy,
              email: newUser.email,
            })
          },
        },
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
    }
    d1Map.set(cacheKey, instance)
  }

  return instance
}

export type AuthEnvInput = {
  DB: D1Database
  BETTER_AUTH_SECRET?: string
  ENVIRONMENT?: string
  SIGNUP_POLICY?: string
  AUTH_EMAIL_SENDER?: string
  SUPER_ADMIN_EMAILS?: string
  ENTRA_CLIENT_ID?: string
  ENTRA_CLIENT_SECRET?: string
  ENTRA_TENANT_ID?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
}

/**
 * Production entry point: resolves env-driven auth policies (signup policy,
 * email sender) so every caller enforces the same gate. Direct `createAuth`
 * calls without `policies` keep the permissive default for tests/harnesses.
 */
export function createAuthForEnv(env: AuthEnvInput, baseURL: string) {
  return createAuth(env.DB, {
    secret: env.BETTER_AUTH_SECRET,
    baseURL,
    allowDevOrigins: isDevEnvironment(env),
    entra: {
      clientId: env.ENTRA_CLIENT_ID,
      clientSecret: env.ENTRA_CLIENT_SECRET,
      tenantId: env.ENTRA_TENANT_ID,
    },
    google: {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    },
    policies: resolveAuthPolicies(env),
    superAdminEmails: parseSuperAdminEmails(env.SUPER_ADMIN_EMAILS),
  })
}

export { getSessionForRequest } from './session-cache'

/** The type of the auth instance returned by `createAuth`. */
export type Auth = ReturnType<typeof createAuth>
