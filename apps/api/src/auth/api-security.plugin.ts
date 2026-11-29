import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import {
  applyApiSecurityHeaders,
  CORS_PREFLIGHT_CACHE_CONTROL,
  type MutableHeaders,
  parseBooleanEnv,
  setCorsHeaders,
  toResponseHeaders,
} from './cors'
import {
  type AuthorizationPrincipal,
  requiresAuthorizationCheck,
  authorizeApiRequest,
} from './authorization'
import { parseAccessClaims, validateRequestJwt, type AccessTokenClaims } from './jwt'
import { resolveFastPathActor, type FastPathActor } from './access-token-guard'
import { requiresCsrf, validateCsrfToken } from './csrf.middleware'
import {
  consumeRateLimitDistributed,
  DEFAULT_RATE_LIMIT_POLICIES,
  getRateLimitCategory,
  getRateLimitKey,
  getTenantRateLimitKey,
  type RateLimitCategory,
} from './rate-limit.middleware'
import type { TenantRateLimitPolicy } from '@/host/host-policies'
import type { TenantRateLimitResolver } from '@/host/rate-limits'
import {
  type ActorRole,
  type ActorSessionDetails,
  type TenantActorRole,
  resolveActorSessionDetails,
  resolveTenantRoleForActor,
} from './rbac'
import { rbacService } from './rbac.service'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from './super-admin'
import { isSuperAdminMissingMfa, MFA_REQUIRED_CODE, MFA_REQUIRED_MESSAGE } from './mfa'
import { createDb } from '@/database/db'
import { hasValidMcpApiKey, TENANT_MCP_PATH } from '@/mcp/mcp-auth'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { getRequestPathname, getRequestUrl } from '@/shared/utils/request-url'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { tenantsService } from '@/tenants/tenants.service'
import {
  getCachedTenant,
  setCachedTenant,
  getCachedMembership,
  setCachedMembership,
  setCachedFastActor,
} from '@/tenants/tenant-cache'
import { createErrorEnvelope } from '@/shared/utils/service-response'

function hasRequestPayload(request: Request): boolean {
  if (!['POST', 'PUT', 'PATCH'].includes(request.method.toUpperCase())) {
    return false
  }
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsed = Number(contentLength)
    if (Number.isFinite(parsed)) {
      return parsed > 0
    }
  }
  if (request.headers.has('transfer-encoding')) {
    return true
  }
  return request.body !== null
}

function isApiRequestPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/')
}

function isHealthPath(pathname: string): boolean {
  return pathname === '/api' || pathname === '/api/health' || pathname === '/api/health/live'
}

function isAuthPath(pathname: string): boolean {
  return pathname === '/api/auth' || pathname.startsWith('/api/auth/')
}

function isBootstrapAuthPath(pathname: string): boolean {
  return pathname === '/api/bootstrap/provision-tenant'
}

function isSessionAuthPath(pathname: string): boolean {
  return pathname === '/api/me' || isBootstrapAuthPath(pathname)
}

function shouldResolveActorSession(pathname: string, method: string): boolean {
  return (
    isSessionAuthPath(pathname) ||
    requiresAuthorizationCheck(pathname, method) ||
    requiresCsrf(pathname, method)
  )
}

function shouldRateLimitRequest(pathname: string): boolean {
  if (!isApiRequestPath(pathname)) return false
  if (isHealthPath(pathname) || pathname === '/api/docs') return false
  return true
}

function isAssetsUploadPath(pathname: string): boolean {
  return pathname === '/api/admin/assets/upload' || pathname.endsWith('/admin/assets/upload')
}

function isSupportedContentType(pathname: string, contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) return false
  const contentType = contentTypeHeader.toLowerCase()
  if (isAssetsUploadPath(pathname)) {
    return (
      contentType.includes('application/json') || contentType.includes('multipart/form-data')
    )
  }
  return contentType.includes('application/json')
}

function unsupportedContentTypeMessage(pathname: string): string {
  if (isAssetsUploadPath(pathname)) {
    return 'Unsupported content type. Use application/json or multipart/form-data.'
  }
  return 'Unsupported content type. Use application/json.'
}

export type ApiSecurityGuardOptions = {
  hstsHeader?: string | null
  resolveAllowedCorsOrigin: (request: Request, pathname: string) => Promise<string | null>
  resolveTenantRateLimit?: TenantRateLimitResolver
}

type CorsOriginResolver = ApiSecurityGuardOptions['resolveAllowedCorsOrigin']
type GuardDb = ReturnType<typeof createDb>
type AuthorizationDecision = ReturnType<typeof authorizeApiRequest>
type ErrorEnvelope = ReturnType<typeof createErrorEnvelope>

type GuardSet = {
  status?: unknown
  headers?: unknown
}

type GuardFailure = {
  status: number
  envelope: ErrorEnvelope
  headers?: Record<string, string>
}

type GuardStep<T> = { ok: true; value: T } | { ok: false; failure: GuardFailure }

type RateLimitCounter = { allowed: boolean; resetAt: number }

type RateLimitDenial = {
  scope: 'caller' | 'tenant'
  resetAt: number
}

type ActorIdentity = {
  actorId?: string
  actorRole?: ActorRole
  actorSessionRoleRaw?: string
  actorUserRoleRaw?: string
  actorEmail?: string
  mfaVerified: boolean
  emailVerified: boolean
}

type TenantAccess = {
  tenantId?: string
  tenantRole?: TenantActorRole
  customTenantRole?: string
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function rejectRequest(set: GuardSet, failure: GuardFailure): ErrorEnvelope {
  set.status = failure.status
  if (failure.headers) {
    Object.assign(set.headers as MutableHeaders, failure.headers)
  }
  return failure.envelope
}

async function applyCorsOrigin(
  request: Request,
  pathname: string,
  headers: MutableHeaders,
  resolveAllowedCorsOrigin: CorsOriginResolver
): Promise<void> {
  const allowedOrigin = await resolveAllowedCorsOrigin(request, pathname)
  if (allowedOrigin) {
    setCorsHeaders(headers, allowedOrigin)
  }
}

function usesMcpApiKey(
  request: Request,
  method: string,
  pathname: string,
  typedEnv: Env
): boolean {
  return method === 'POST' && TENANT_MCP_PATH.test(pathname) && hasValidMcpApiKey(request, typedEnv)
}

async function checkAccessJwt(
  request: Request,
  typedEnv: Env,
  shouldCheckAuthorization: boolean
): Promise<GuardStep<AccessTokenClaims | undefined>> {
  if (!shouldCheckAuthorization) return { ok: true, value: undefined }

  const jwtValidation = await validateRequestJwt(request, {
    secret: typedEnv.JWT_HS256_SECRET,
    issuer: typedEnv.JWT_ISSUER,
    audience: typedEnv.JWT_AUDIENCE,
    required: parseBooleanEnv(typedEnv.JWT_REQUIRED_FOR_ADMIN),
  })
  if (!jwtValidation.valid) {
    return {
      ok: false,
      failure: {
        status: 401,
        envelope: createErrorEnvelope(jwtValidation.code, jwtValidation.message),
      },
    }
  }
  if (!jwtValidation.payload) return { ok: true, value: undefined }
  return { ok: true, value: parseAccessClaims(jwtValidation.payload) }
}

async function resolveFastPathStep(
  input: {
    request: Request
    accessClaims: AccessTokenClaims | undefined
    shouldCheckAuthorization: boolean
    pathname: string
    tenantSlug: string | undefined
    kv: Env['CACHE']
  }
): Promise<GuardStep<FastPathActor | undefined>> {
  const { request, accessClaims, shouldCheckAuthorization, pathname, tenantSlug, kv } = input
  if (!accessClaims || !shouldCheckAuthorization || isSessionAuthPath(pathname)) {
    return { ok: true, value: undefined }
  }

  try {
    const fastResult = await resolveFastPathActor({ claims: accessClaims, tenantSlug, kv })
    if (fastResult.kind === 'stale') {
      return {
        ok: false,
        failure: {
          status: 401,
          envelope: createErrorEnvelope(
            'TOKEN_STALE',
            'Access token is stale; refresh and retry'
          ),
        },
      }
    }
    const actor = fastResult.kind === 'hit' ? fastResult.actor : undefined
    if (actor) {
      setCachedFastActor(request, actor, tenantSlug)
    }
    return { ok: true, value: actor }
  } catch (err) {
    logger.warn('fast_path_resolution_failed', { error: describeError(err) })
    return { ok: true, value: undefined }
  }
}

function identityFromFastActor(fastActor: FastPathActor | undefined): ActorIdentity {
  return {
    actorId: fastActor?.actorId,
    actorRole: fastActor?.actorRole,
    actorSessionRoleRaw: undefined,
    actorUserRoleRaw: undefined,
    actorEmail: fastActor?.actorEmail,
    mfaVerified: fastActor?.mfaVerified === true,
    emailVerified: fastActor?.emailVerified === true,
  }
}

function identityFromSession(actor: ActorSessionDetails): ActorIdentity {
  return {
    actorId: actor.actorId,
    actorRole: actor.actorRole,
    actorSessionRoleRaw: actor.actorSessionRoleRaw,
    actorUserRoleRaw: actor.actorUserRoleRaw,
    actorEmail: actor.actorEmail,
    mfaVerified: actor.mfaVerified === true,
    emailVerified: actor.actorEmailVerified === true,
  }
}

async function resolveActorIdentity(
  request: Request,
  fastActor: FastPathActor | undefined,
  pathname: string,
  method: string
): Promise<ActorIdentity> {
  const identity = identityFromFastActor(fastActor)
  if (fastActor || !shouldResolveActorSession(pathname, method)) {
    return identity
  }
  try {
    return identityFromSession(await resolveActorSessionDetails(request))
  } catch (err) {
    logger.warn('actor_session_resolution_failed', { error: describeError(err) })
    return identity
  }
}

async function resolveRateLimitPolicy(
  tenantSlug: string | undefined,
  category: RateLimitCategory,
  resolveTenantRateLimit: TenantRateLimitResolver | undefined
): Promise<TenantRateLimitPolicy> {
  if (tenantSlug && resolveTenantRateLimit) {
    return resolveTenantRateLimit(tenantSlug, category)
  }
  return DEFAULT_RATE_LIMIT_POLICIES[category]
}

function pickRateLimitDenial(
  rate: RateLimitCounter,
  tenantRate: RateLimitCounter | undefined
): RateLimitDenial | undefined {
  if (!rate.allowed) return { scope: 'caller', resetAt: rate.resetAt }
  if (tenantRate && !tenantRate.allowed) return { scope: 'tenant', resetAt: tenantRate.resetAt }
  return undefined
}

function rateLimitFailure(
  denial: RateLimitDenial,
  category: RateLimitCategory,
  policy: TenantRateLimitPolicy,
  tenantLimit: number | undefined
): GuardFailure {
  const retryAfterSeconds = Math.max(1, Math.ceil((denial.resetAt - Date.now()) / 1000))
  const upgradeUrl = policy.upgradeUrl
  return {
    status: 429,
    headers: { 'Retry-After': String(retryAfterSeconds) },
    envelope: createErrorEnvelope('RATE_LIMITED', 'Too many requests', {
      dimension: category,
      kind: 'rate',
      scope: denial.scope,
      limit: denial.scope === 'caller' ? policy.limit : tenantLimit,
      retryAfterSeconds,
      ...(upgradeUrl && { upgradeUrl }),
    }),
  }
}

async function checkRateLimits(input: {
  request: Request
  source: unknown
  pathname: string
  method: string
  tenantSlug: string | undefined
  actorId: string | undefined
  kv: Env['CACHE']
  resolveTenantRateLimit: TenantRateLimitResolver | undefined
}): Promise<GuardFailure | undefined> {
  const category = getRateLimitCategory(input.pathname, input.method)
  const policy = await resolveRateLimitPolicy(
    input.tenantSlug,
    category,
    input.resolveTenantRateLimit
  )
  const clientIp = input.request.headers.get('cf-connecting-ip') ?? undefined
  const rate = await consumeRateLimitDistributed(
    getRateLimitKey(input.pathname, input.method, input.actorId, input.tenantSlug, clientIp),
    {
      kv: input.kv,
      windowMs: policy.windowMs,
      limit: policy.limit,
      source: input.source,
    }
  )
  const tenantLimit = policy.tenantLimit
  const tenantRate =
    rate.allowed && input.tenantSlug && tenantLimit
      ? await consumeRateLimitDistributed(getTenantRateLimitKey(input.tenantSlug, category), {
          kv: input.kv,
          windowMs: policy.windowMs,
          limit: tenantLimit,
          source: input.source,
        })
      : undefined

  const denial = pickRateLimitDenial(rate, tenantRate)
  if (!denial) return undefined
  return rateLimitFailure(denial, category, policy, tenantLimit)
}

async function checkCsrf(
  request: Request,
  pathname: string,
  method: string,
  secret: string
): Promise<GuardFailure | undefined> {
  if (!requiresCsrf(pathname, method)) return undefined
  if (await validateCsrfToken(request, secret)) return undefined
  return {
    status: 403,
    envelope: createErrorEnvelope('CSRF_REQUIRED', 'Invalid or missing CSRF token'),
  }
}

async function lookupTenantMembership(input: {
  request: Request
  db: GuardDb
  d1: Env['DB']
  actorId: string
  tenantSlug: string
}): Promise<{ tenantId?: string; tenantRole?: TenantActorRole }> {
  let tenantPromise = getCachedTenant(input.request, input.tenantSlug)
  if (!tenantPromise) {
    tenantPromise = tenantsService
      .findByIdOrSlug(input.db, input.tenantSlug)
      .then((r) => (r.success ? r.data : undefined))
    setCachedTenant(input.request, input.tenantSlug, tenantPromise)
  }
  const tenantObj = await tenantPromise
  const tenantId = tenantObj?.id

  let rolePromise = getCachedMembership(input.request, input.actorId, input.tenantSlug)
  if (!rolePromise) {
    rolePromise = resolveTenantRoleForActor(input.d1, input.actorId, input.tenantSlug).then(
      (r) => r ?? null
    )
    setCachedMembership(input.request, input.actorId, input.tenantSlug, rolePromise)
    if (tenantId) {
      setCachedMembership(input.request, input.actorId, tenantId, rolePromise)
    }
  }
  const roleResult = await rolePromise
  return {
    tenantId,
    tenantRole: roleResult ? (roleResult as TenantActorRole) : undefined,
  }
}

async function resolveTenantAccess(input: {
  request: Request
  db: GuardDb | undefined
  d1: Env['DB']
  actorId: string | undefined
  tenantSlug: string | undefined
  fastActor: FastPathActor | undefined
}): Promise<TenantAccess> {
  const { request, db, d1, actorId, tenantSlug, fastActor } = input
  let tenantId = fastActor?.tenantId
  let tenantRole = fastActor?.tenantRole
  let customTenantRole = fastActor?.customTenantRole

  if (fastActor && tenantSlug && !tenantId) {
    customTenantRole = undefined
    tenantId = undefined
    tenantRole = undefined
  }

  const needsMembershipLookup = !fastActor || (!!tenantSlug && !tenantId)
  if (needsMembershipLookup && actorId && tenantSlug && db) {
    const membership = await lookupTenantMembership({ request, db, d1, actorId, tenantSlug })
    tenantId = membership.tenantId
    tenantRole = membership.tenantRole
  }

  return { tenantId, tenantRole, customTenantRole }
}

function buildAuthorizationPrincipal(input: {
  fastActor: FastPathActor | undefined
  identity: ActorIdentity
  tenantRole: TenantActorRole | undefined
  superAdminEmails: string[]
}): AuthorizationPrincipal {
  return {
    actorId: input.identity.actorId,
    actorRole: input.identity.actorRole,
    tenantRole: input.tenantRole,
    isSuperAdmin:
      input.fastActor?.isSuperAdminByToken === true ||
      hasSuperAdminRole(input.identity.actorSessionRoleRaw) ||
      hasSuperAdminRole(input.identity.actorUserRoleRaw),
    isSuperAdminByEmail: isSuperAdminEmail(
      input.identity.actorEmail,
      input.superAdminEmails,
      input.identity.emailVerified
    ),
  }
}

async function authorizeWithCustomPermissions(input: {
  pathname: string
  method: string
  principal: AuthorizationPrincipal
  tenantId: string | undefined
  db: GuardDb | undefined
  fastActor: FastPathActor | undefined
  access: TenantAccess
}): Promise<AuthorizationDecision> {
  const authorization = authorizeApiRequest({
    pathname: input.pathname,
    method: input.method,
    principal: input.principal,
  })
  if (
    authorization.allowed ||
    authorization.code !== 'FORBIDDEN' ||
    !input.tenantId ||
    !input.db
  ) {
    return authorization
  }

  const roleForPerms =
    input.access.customTenantRole ?? (!input.fastActor ? input.access.tenantRole : undefined)
  if (!roleForPerms) return authorization

  const permissionsResult = await rbacService.getEffectivePermissions(
    input.db,
    input.tenantId,
    roleForPerms
  )
  if (!permissionsResult.success) return authorization

  return authorizeApiRequest({
    pathname: input.pathname,
    method: input.method,
    principal: input.principal,
    customPermissions: permissionsResult.data,
  })
}

function checkSuperAdminMfa(input: {
  fastActor: FastPathActor | undefined
  identity: ActorIdentity
  typedEnv: Env
}): GuardFailure | undefined {
  const superAdminMissingMfa = isSuperAdminMissingMfa(
    {
      email: input.identity.actorEmail,
      emailVerified: input.identity.emailVerified,
      userRole: input.fastActor?.isSuperAdminByToken
        ? 'superadmin'
        : input.identity.actorUserRoleRaw,
      sessionRole: input.identity.actorSessionRoleRaw,
      mfaVerified: input.identity.mfaVerified,
    },
    input.typedEnv
  )
  if (!superAdminMissingMfa) return undefined
  return { status: 403, envelope: createErrorEnvelope(MFA_REQUIRED_CODE, MFA_REQUIRED_MESSAGE) }
}

async function checkAuthorization(input: {
  request: Request
  pathname: string
  method: string
  tenantSlug: string | undefined
  typedEnv: Env
  fastActor: FastPathActor | undefined
  identity: ActorIdentity
  shouldCheckAuthorization: boolean
}): Promise<GuardFailure | undefined> {
  if (!input.shouldCheckAuthorization) return undefined

  const superAdminEmails = parseSuperAdminEmails(input.typedEnv.SUPER_ADMIN_EMAILS)
  const db =
    input.identity.actorId && input.tenantSlug ? createDb(input.typedEnv.DB) : undefined
  const access = await resolveTenantAccess({
    request: input.request,
    db,
    d1: input.typedEnv.DB,
    actorId: input.identity.actorId,
    tenantSlug: input.tenantSlug,
    fastActor: input.fastActor,
  })

  const principal = buildAuthorizationPrincipal({
    fastActor: input.fastActor,
    identity: input.identity,
    tenantRole: access.tenantRole,
    superAdminEmails,
  })

  const authorization = await authorizeWithCustomPermissions({
    pathname: input.pathname,
    method: input.method,
    principal,
    tenantId: access.tenantId,
    db,
    fastActor: input.fastActor,
    access,
  })
  if (!authorization.allowed) {
    return {
      status: authorization.status,
      envelope: createErrorEnvelope(authorization.code, authorization.message),
    }
  }

  return checkSuperAdminMfa({
    fastActor: input.fastActor,
    identity: input.identity,
    typedEnv: input.typedEnv,
  })
}

export function createApiSecurityGuardPlugin(options: ApiSecurityGuardOptions) {
  const { hstsHeader, resolveAllowedCorsOrigin, resolveTenantRateLimit } = options

  return new Elysia({ name: 'api-security-guard' })
    .onRequest(({ request, set }) => {
      const url = getRequestUrl(request)
      const pathname = url.pathname
      const headers = set.headers as MutableHeaders
      applyApiSecurityHeaders(headers, pathname)
      if (hstsHeader && url.protocol === 'https:') {
        headers['Strict-Transport-Security'] = hstsHeader
      }
      if (isApiRequestPath(pathname) && !isAuthPath(pathname) && hasRequestPayload(request)) {
        const contentType = request.headers.get('content-type')
        if (!isSupportedContentType(pathname, contentType)) {
          set.status = 415
          return createErrorEnvelope(
            'UNSUPPORTED_MEDIA_TYPE',
            unsupportedContentTypeMessage(pathname)
          )
        }
      }
    })
    .options('/*', async ({ request, set }) => {
      const pathname = getRequestPathname(request)
      const allowedOrigin = await resolveAllowedCorsOrigin(request, pathname)
      if (allowedOrigin) {
        setCorsHeaders(set.headers as MutableHeaders, allowedOrigin)
      } else {
        set.headers['Cache-Control'] = CORS_PREFLIGHT_CACHE_CONTROL
      }
      set.status = 204
      return new Response(null, {
        status: 204,
        headers: toResponseHeaders(set.headers as MutableHeaders),
      })
    })
    .onBeforeHandle('global', async (ctx) => {
      const pathname = (ctx as { pathname?: string }).pathname ?? getRequestPathname(ctx.request)
      await applyCorsOrigin(
        ctx.request,
        pathname,
        ctx.set.headers as MutableHeaders,
        resolveAllowedCorsOrigin
      )

      const method = ctx.request.method
      const tenantSlug = extractTenantSlug(pathname)
      const typedEnv = env as Env
      const shouldCheckAuthorization =
        !usesMcpApiKey(ctx.request, method, pathname, typedEnv) &&
        requiresAuthorizationCheck(pathname, method)

      const jwtStep = await checkAccessJwt(ctx.request, typedEnv, shouldCheckAuthorization)
      if (!jwtStep.ok) return rejectRequest(ctx.set, jwtStep.failure)

      const fastStep = await resolveFastPathStep({
        request: ctx.request,
        accessClaims: jwtStep.value,
        shouldCheckAuthorization,
        pathname,
        tenantSlug,
        kv: typedEnv.CACHE,
      })
      if (!fastStep.ok) return rejectRequest(ctx.set, fastStep.failure)
      const fastActor = fastStep.value

      const identity = await resolveActorIdentity(ctx.request, fastActor, pathname, method)

      if (shouldRateLimitRequest(pathname)) {
        const rateLimitFailureResult = await checkRateLimits({
          request: ctx.request,
          source: ctx,
          pathname,
          method,
          tenantSlug,
          actorId: identity.actorId,
          kv: typedEnv.CACHE,
          resolveTenantRateLimit,
        })
        if (rateLimitFailureResult) return rejectRequest(ctx.set, rateLimitFailureResult)
      }

      const csrfFailure = await checkCsrf(
        ctx.request,
        pathname,
        method,
        typedEnv.BETTER_AUTH_SECRET!
      )
      if (csrfFailure) return rejectRequest(ctx.set, csrfFailure)

      const authorizationFailure = await checkAuthorization({
        request: ctx.request,
        pathname,
        method,
        tenantSlug,
        typedEnv,
        fastActor,
        identity,
        shouldCheckAuthorization,
      })
      if (authorizationFailure) return rejectRequest(ctx.set, authorizationFailure)
    })
}
