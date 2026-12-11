import { betterAuth, type BetterAuthOptions } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { createAuthMiddleware } from 'better-auth/api'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { drizzle } from 'drizzle-orm/d1'
import { createDb, type Database } from '@/database/db'
import * as schema from '@/database/schema'
import type { Env } from '@/env'
import { invitesService } from '@/invites/invites.service'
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

const authCache = new WeakMap<object, Map<string, any>>()
const activeAuthMaps = new Set<Map<string, any>>()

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
  for (const map of activeAuthMaps) {
    map.clear()
  }
  activeAuthMaps.clear()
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
    activeAuthMaps.add(d1Map)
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

  const db = drizzle(d1, { schema })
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
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        twoFactor: schema.twoFactor,
      },
    }),
    appName: 'EdgeCMS',
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      requireEmailVerification: Boolean(guards.policies.emailSender),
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
        maxAge: 60 * 5, // 5 minutes
      },
    },
    advanced: {
      crossSubDomainCookies: {
        enabled: false,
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
