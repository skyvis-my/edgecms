import { betterAuth, type BetterAuthOptions } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthMiddleware } from 'better-auth/api'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { drizzle } from 'drizzle-orm/d1'
import { createDb, type Database } from '@/database/db'
import * as schema from '@/database/schema'
import type { Env } from '@/env'
import { invitesService } from '@/invites/invites.service'
import { legalAcceptanceService } from '@/privacy/legal-acceptance.service'
import {
  type AuthEmailSender,
  type AuthPolicies,
  resolveAuthPolicies,
} from './auth-policies'
import {
  PLACEHOLDER_AUTH_SECRET_MESSAGE,
  isPlaceholderAuthSecret,
} from './secret-placeholders'
import {
  enforceSignupPolicy,
  enforceSuperAdminEmailSignup,
  readInviteToken,
} from './signup-policy'
import {
  resolveEntraAuthConfig,
  toBetterAuthMicrosoftProvider,
} from './entra-auth'
import { parseSuperAdminEmails } from './super-admin'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { isDevEnvironment } from '@/env'

export type CreateAuthOptions = {
  secret?: string
  baseURL?: string
  entra?: {
    clientId?: string
    clientSecret?: string
    tenantId?: string
    /** Optional ops echo; must match `${baseURL}/api/auth/callback/microsoft`. */
    redirectUri?: string
  }
  google?: {
    clientId?: string
    clientSecret?: string
  }
  policies?: AuthPolicies
  superAdminEmails?: string[]
  /** ENVIRONMENT marker, used only to gate localhost trusted origins. */
  environment?: string
}

const DEFAULT_POLICIES: AuthPolicies = { signupPolicy: 'open', requireMfaForSuperAdmins: false }

const SECOND_FACTOR_PATHS = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/verify-otp',
])

// fallow-ignore-next-line unused-export
export function isSecondFactorPath(path: string | undefined): boolean {
  return path !== undefined && SECOND_FACTOR_PATHS.has(path)
}

type SessionHookContext = {
  path?: string
  context?: { session?: { session?: { userId?: string; mfaVerified?: unknown } } | null }
} | null

// fallow-ignore-next-line unused-export
export function resolveSessionMfa(
  newSession: { userId: string },
  ctx: SessionHookContext | undefined
): boolean {
  if (isSecondFactorPath(ctx?.path)) return true
  if (ctx?.path === '/two-factor/disable') return false
  const current = ctx?.context?.session?.session
  return current?.userId === newSession.userId && current?.mfaVerified === true
}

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
  twoFactor: schema.twoFactor,
}

function buildOptionsKey(options?: CreateAuthOptions): string {
  const policies = options?.policies ?? DEFAULT_POLICIES
  return [
    options?.secret ?? '',
    options?.baseURL ?? '',
    options?.entra?.clientId ?? '',
    options?.entra?.clientSecret ?? '',
    options?.entra?.tenantId ?? '',
    options?.entra?.redirectUri ?? '',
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

type SignupGuards = {
  gateDb: Database
  policies: AuthPolicies
  superAdminEmails: string[]
}

function assertAuthSecret(options?: CreateAuthOptions): string {
  const secret = options?.secret?.trim()
  if (!secret || secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be configured and at least 32 characters long')
  }
  if (isPlaceholderAuthSecret(secret)) {
    throw new Error(`BETTER_AUTH_SECRET ${PLACEHOLDER_AUTH_SECRET_MESSAGE}`)
  }
  return secret
}

function isCacheableD1(d1: D1Database): boolean {
  return typeof d1 === 'object' && d1 !== null
}

function readCachedAuth(d1: D1Database, cacheKey: string): any {
  if (!isCacheableD1(d1)) return undefined
  return authCache.get(d1)?.get(cacheKey)
}

function storeCachedAuth(d1: D1Database, cacheKey: string, instance: any): void {
  if (!isCacheableD1(d1)) return
  let d1Map = authCache.get(d1)
  if (!d1Map) {
    d1Map = new Map()
    authCache.set(d1, d1Map)
  }
  d1Map.set(cacheKey, instance)
}

function buildTrustedOrigins(baseURL: string | undefined, environment?: string): string[] {
  // Localhost origins are dev-only: in production they would let any local
  // process page ride a victim's session cross-origin. CORS already gates
  // its localhost seed on dev; trusted origins must match.
  const localhostOrigins = isDevEnvironment({ ENVIRONMENT: environment })
    ? [
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        'http://localhost:4173',
        'http://127.0.0.1:4173',
        'http://localhost:8787',
        'http://127.0.0.1:8787',
      ]
    : []
  return Array.from(
    new Set(
      [
        baseURL,
        ...localhostOrigins,
      ]
        .filter((origin): origin is string => Boolean(origin))
        .map((origin) => origin.replace(/\/$/, ''))
    )
  )
}

function buildEmailVerification(
  emailSender: AuthEmailSender | undefined
): Partial<Pick<BetterAuthOptions, 'emailVerification'>> {
  if (!emailSender) return {}
  return {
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
}

function buildSocialProviders(
  options?: CreateAuthOptions,
  microsoftProvider?: ReturnType<typeof toBetterAuthMicrosoftProvider>
): BetterAuthOptions['socialProviders'] {
  return {
    ...(microsoftProvider ? { microsoft: microsoftProvider } : {}),
    ...(options?.google?.clientId && options?.google?.clientSecret
      ? {
          google: {
            clientId: options.google.clientId,
            clientSecret: options.google.clientSecret,
          },
        }
      : {}),
  }
}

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

function buildSignupHooks(guards: SignupGuards): NonNullable<BetterAuthOptions['hooks']> {
  return {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== '/sign-up/email') return
      const email = (ctx.body as { email?: unknown } | undefined)?.email
      const normalizedEmail = typeof email === 'string' ? email : ''
      enforceSuperAdminEmailSignup({
        email: normalizedEmail,
        superAdminEmails: guards.superAdminEmails,
        emailVerified: false,
        verificationEnforced: Boolean(guards.policies.emailSender),
      })
      await enforceSignupPolicy(guards.gateDb, {
        policy: guards.policies.signupPolicy,
        email: normalizedEmail,
        inviteToken: readInviteToken(ctx),
        mode: 'check',
      })
    }),
    // R11 P1-2 (MAIN parity): server-side revocation of OTHER sessions after
    // a password change (better-auth only honours the client-sent flag,
    // which no UI sends). Must resolve an object: runAfterHooks dereferences
    // result.headers.
    after: async (ctx) => {
      await revokeOtherSessionsAfterPasswordChange(
        ctx as unknown as SessionRevocationContext
      )
      return {}
    },
  }
}

function buildDatabaseHooks(
  guards: SignupGuards
): NonNullable<BetterAuthOptions['databaseHooks']> {
  const { gateDb, policies, superAdminEmails } = guards
  return {
    user: {
      create: {
        async before(newUser, ctx) {
          enforceSuperAdminEmailSignup({
            email: newUser.email,
            superAdminEmails,
            emailVerified: newUser.emailVerified === true,
            verificationEnforced: Boolean(policies.emailSender),
          })
          await enforceSignupPolicy(gateDb, {
            policy: policies.signupPolicy,
            email: newUser.email,
            inviteToken: readInviteToken(ctx),
            mode: 'consume',
          })
        },
        async after(createdUser, ctx) {
          // Record acceptance of the legal documents shown on the sign-up
          // page. Best-effort: never fail account creation over it.
          await legalAcceptanceService.recordInitialAcceptances(gateDb, {
            userId: createdUser.id,
          })
          if (policies.signupPolicy !== 'invite-only') return
          const token = readInviteToken(ctx)
          if (token) await invitesService.complete(gateDb, { token, userId: createdUser.id })
        },
      },
    },
    session: {
      create: {
        async before(newSession, ctx) {
          return { data: { ...newSession, mfaVerified: resolveSessionMfa(newSession, ctx) } }
        },
      },
    },
  }
}

export function createAuth(d1: D1Database, options?: CreateAuthOptions) {
  const secret = assertAuthSecret(options)

  const cacheKey = buildOptionsKey(options)
  const cached = readCachedAuth(d1, cacheKey)
  if (cached) {
    return cached
  }

  const db = drizzle(d1, { schema: authTables })
  const guards: SignupGuards = {
    gateDb: createDb(d1),
    policies: options?.policies ?? DEFAULT_POLICIES,
    superAdminEmails: options?.superAdminEmails ?? [],
  }

  const microsoftProvider = toBetterAuthMicrosoftProvider(
    resolveEntraAuthConfig({
      baseURL: options?.baseURL ?? 'http://localhost:8787',
      ENTRA_CLIENT_ID: options?.entra?.clientId,
      ENTRA_CLIENT_SECRET: options?.entra?.clientSecret,
      ENTRA_TENANT_ID: options?.entra?.tenantId,
      ENTRA_REDIRECT_URI: options?.entra?.redirectUri,
    })
  )

  const instance = betterAuth({
    basePath: '/api/auth',
    secret,
    baseURL: options?.baseURL,
    trustedOrigins: buildTrustedOrigins(options?.baseURL, options?.environment),
    database: drizzleAdapter(db, {
      provider: 'sqlite',
      schema: authTables,
    }),
    appName: 'EdgeCMS',
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      requireEmailVerification: Boolean(guards.policies.emailSender),
      // Without a sender better-auth throws RESET_PASSWORD_DISABLED and the
      // forgot-password form's success toast could never be truthful. The
      // reset link lands on /reset-password?token=... (admin route). MAIN parity.
      ...(guards.policies.emailSender
        ? {
            async sendResetPassword({
              user,
              url,
            }: {
              user: { email: string }
              url: string
            }) {
              // PE-240: token to fragment (see MAIN) — never in logs/history.
              let resetUrl = url
              try {
                const parsed = new URL(url)
                const token = parsed.searchParams.get('token')
                if (token) {
                  parsed.searchParams.delete('token')
                  parsed.hash = `token=${encodeURIComponent(token)}`
                  resetUrl = parsed.toString()
                }
              } catch {
                // keep the original URL if it is not parseable
              }
              await guards.policies.emailSender!.send({
                to: user.email,
                subject: 'Reset your password',
                text: `Open this link to reset your password:\n\n${resetUrl}\n\nIf you did not request this, ignore this email.`,
              })
            },
          }
        : {}),
      revokeSessionsOnPasswordReset: true,
    },
    ...buildEmailVerification(guards.policies.emailSender),
    user: {
      additionalFields: {
        role: {
          type: 'string',
          defaultValue: 'viewer',
          input: false,
        },
      },
    },
    plugins: [twoFactor({ issuer: 'EdgeCMS' })],
    hooks: buildSignupHooks(guards),
    databaseHooks: buildDatabaseHooks(guards),
    session: {
      additionalFields: {
        mfaVerified: {
          type: 'boolean',
          defaultValue: false,
          required: false,
          input: false,
        },
      },
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // refresh session every 24 hours
      cookieCache: {
        enabled: true,
        // R39 P2-01: revocation lag is bounded by this TTL (a revoked
        // session's signed cache is honored until it lapses) — 60s, not
        // 300s. Privileged mints already fresh-read the role claim.
        maxAge: 60,
      },
    },
    advanced: {
      crossSubDomainCookies: {
        enabled: false,
      },
    },
    // R6 P1: no implicit OAuth->password linking. Without this, an
    // attacker pre-registering a super-admin allowlisted email (while
    // verification is merely enforced, which the signup guard permits)
    // relies solely on better-auth's requireLocalEmailVerified default;
    // pin both rails explicitly. Explicit linkSocial from an authenticated
    // session still works.
    account: {
      accountLinking: {
        disableImplicitLinking: true,
        requireLocalEmailVerified: true,
      },
    },
    socialProviders: buildSocialProviders(options, microsoftProvider),
  })

  storeCachedAuth(d1, cacheKey, instance)

  return instance
}

type AuthEnv = Pick<
  Env,
  | 'DB'
  | 'BETTER_AUTH_SECRET'
  | 'ENVIRONMENT'
  | 'ENTRA_CLIENT_ID'
  | 'ENTRA_CLIENT_SECRET'
  | 'ENTRA_TENANT_ID'
  | 'ENTRA_REDIRECT_URI'
  | 'GOOGLE_CLIENT_ID'
  | 'GOOGLE_CLIENT_SECRET'
  | 'SIGNUP_POLICY'
  | 'AUTH_EMAIL_SENDER'
  | 'SUPER_ADMIN_REQUIRE_MFA'
  | 'SUPER_ADMIN_EMAILS'
>

export function createAuthForEnv(env: AuthEnv, baseURL: string) {
  const entra = resolveEntraAuthConfig({
    baseURL,
    ENTRA_CLIENT_ID: env.ENTRA_CLIENT_ID,
    ENTRA_CLIENT_SECRET: env.ENTRA_CLIENT_SECRET,
    ENTRA_TENANT_ID: env.ENTRA_TENANT_ID,
    ENTRA_REDIRECT_URI: env.ENTRA_REDIRECT_URI,
  })
  return createAuth(env.DB, {
    secret: env.BETTER_AUTH_SECRET,
    baseURL,
    environment: env.ENVIRONMENT,
    entra: {
      clientId: entra.clientId,
      clientSecret: entra.clientSecret,
      tenantId: entra.tenantId,
      redirectUri: entra.redirectUri,
    },
    google: {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    },
    policies: resolveAuthPolicies(env),
    superAdminEmails: parseSuperAdminEmails(env.SUPER_ADMIN_EMAILS),
  })
}

// fallow-ignore-next-line unused-export
export { getSessionForRequest } from './session-cache'

export type Auth = ReturnType<typeof createAuth>
