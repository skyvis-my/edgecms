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


/**
 * Global ceiling for DECLARED request sizes on mutating API routes, refused
 * in `onRequest` before Elysia parses (buffers) the body. The upload/import
 * route handlers enforce their tighter size budgets once bytes are known;
 * this ceiling only refuses absurd declared bodies up front.
 */
export const MAX_DECLARED_REQUEST_BYTES = 40 * 1024 * 1024

function declaredContentLength(request: Request): number | null {
  const raw = request.headers.get('content-length')
  if (raw === null) return null
  const declared = Number(raw)
  if (!Number.isFinite(declared) || declared < 0) return null
  return declared
}

function hasRequestPayload(request: Request): boolean {
  // DELETE can carry a body too; excluding it skipped the 411/413 gates (W5-01 P1).
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())) {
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

/**
 * Requests already charged on the anonymous caller key by `onRequest`
 * (credentialed actor-path requests, W4-01 fork port). Suppresses only the
 * duplicate identical-key caller charge in `checkRateLimits`; the tenant
 * bucket and the resolved-actor charge still run in full.
 */
const preChargedAnonymous = new WeakMap<Request, true>()

/**
 * Requests already charged on the caller bucket by `onRequest` because no
 * actor can ever resolve for them (actorless paths, MAIN parity W5-27 P3).
 * Their 422/415 rejections fire before `onBeforeHandle`, so without the
 * pre-charge they were free to flood forever. Marks the request so
 * `checkRateLimits` skips only the caller consume; the tenant bucket
 * still charges normally.
 */
const preValidationCharged = new WeakMap<Request, true>()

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
  rate: RateLimitCounter | undefined,
  tenantRate: RateLimitCounter | undefined
): RateLimitDenial | undefined {
  if (rate && !rate.allowed) return { scope: 'caller', resetAt: rate.resetAt }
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
  /**
   * Caller bucket already paid on the identical anonymous key by the
   * `onRequest` pre-charge (actor unresolved): skip only the caller consume.
   * The tenant bucket still charges normally.
   */
  skipCaller?: boolean
}): Promise<GuardFailure | undefined> {
  const category = getRateLimitCategory(input.pathname, input.method)
  const policy = await resolveRateLimitPolicy(
    input.tenantSlug,
    category,
    input.resolveTenantRateLimit
  )
  const clientIp = input.request.headers.get('cf-connecting-ip') ?? undefined
  const rate = input.skipCaller
    ? undefined
    : await consumeRateLimitDistributed(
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
    rate?.allowed !== false && input.tenantSlug && tenantLimit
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
    .onRequest(async ({ request, set }) => {
      const url = getRequestUrl(request)
      const pathname = url.pathname
      const headers = set.headers as MutableHeaders
      applyApiSecurityHeaders(headers, pathname)
      if (hstsHeader && url.protocol === 'https:') {
        headers['Strict-Transport-Security'] = hstsHeader
      }
      // W4-01 fork port: credentialed requests to actor-resolvable paths pay
      // the anonymous caller bucket HERE, before session resolution / JWT
      // rejection downstream can be flooded for free. Additional gate only:
      // the tenant-resolved policy charge in onBeforeHandle still runs (the
      // caller consume is skipped only while the actor stays unresolved).
      // Actorless paths (no actor can ever resolve) pay HERE too (W5-27 P3,
      // MAIN parity): their validation/content-type rejections fire before
      // onBeforeHandle, so without this charge they were entirely free.
      // T59 fix (Option C): tenant-scoped requests pre-charge under the
      // RESOLVED tenant policy, never the default. The pre-charge consumes
      // the identical caller bucket the onBeforeHandle limiter would, and
      // skipCaller suppresses that later consume — charging the default
      // limit here would silently discard a stricter (or looser) host
      // limit. resolveRateLimitPolicy returns the default when no tenant
      // slug/resolver applies; the production resolver is cached (30s).
      const actorlessPath = !shouldResolveActorSession(pathname, request.method)
      if (
        shouldRateLimitRequest(pathname) &&
        request.method !== 'OPTIONS' &&
        (actorlessPath ||
          request.headers.has('authorization') ||
          request.headers.has('x-edgecms-content-token') ||
          request.headers.has('x-edgecms-admin-token') ||
          request.headers.has('x-edgecms-api-key') ||
          request.headers.has('cookie'))
      ) {
        const category = getRateLimitCategory(pathname, request.method)
        const policy = await resolveRateLimitPolicy(
          extractTenantSlug(pathname),
          category,
          resolveTenantRateLimit
        )
        const rate = await consumeRateLimitDistributed(
          getRateLimitKey(
            pathname,
            request.method,
            undefined,
            extractTenantSlug(pathname),
            request.headers.get('cf-connecting-ip') ?? undefined
          ),
          {
            kv: (env as Env).CACHE,
            windowMs: policy.windowMs,
            limit: policy.limit,
            source: { request, set },
          }
        )
        if (!rate.allowed) {
          const failure = rateLimitFailure(
            { scope: 'caller', resetAt: rate.resetAt },
            category,
            policy,
            undefined
          )
          set.status = failure.status
          for (const [name, value] of Object.entries(failure.headers ?? {})) {
            headers[name] = value
          }
          return failure.envelope
        }
        if (actorlessPath) {
          preValidationCharged.set(request, true)
        } else {
          preChargedAnonymous.set(request, true)
        }
      }
      // Undeclared-length bodies fail closed with 411: Elysia buffers the
      // full body before handler caps apply, so a chunked request of unbounded
      // size is an isolate-memory amplifier and the declared-size ceiling
      // below never sees it. Every first-party client (browser fetch sets
      // Content-Length for string/FormData bodies) declares its length; the
      // upload/import routes already 411 on their own — this extends the same
      // rule to every mutating API route, including /api/auth/* (whose
      // content-type gate further down deliberately does not apply).
      if (isApiRequestPath(pathname) && hasRequestPayload(request)) {
        const transferEncoding = request.headers.get('transfer-encoding')
        // W5-01 P1: a streamed body with NEITHER Content-Length NOR
        // Transfer-Encoding also has no declared length and must fail closed.
        if (declaredContentLength(request) === null) {
          logger.warn('request_undeclared_length_rejected', {
            stage: 'on_request',
            hasTransferEncoding: transferEncoding !== null,
          })
          set.status = 411
          return createErrorEnvelope(
            'LENGTH_REQUIRED',
            'Requests must declare Content-Length; chunked request bodies are not accepted on this API'
          )
        }
      }
      // Global declared-size ceiling: refuse absurd declared bodies before
      // Elysia parses (buffers) them. Requests without a declared length
      // fall through here — handler-side validation still applies.
      const declaredRequestBytes = declaredContentLength(request)
      if (
        isApiRequestPath(pathname) &&
        hasRequestPayload(request) &&
        declaredRequestBytes !== null &&
        declaredRequestBytes > MAX_DECLARED_REQUEST_BYTES
      ) {
        logger.warn('request_declared_size_rejected', {
          declaredBytes: declaredRequestBytes,
          budgetBytes: MAX_DECLARED_REQUEST_BYTES,
          stage: 'on_request',
        })
        set.status = 413
        return createErrorEnvelope(
          'PAYLOAD_TOO_LARGE',
          `Request body declares ${declaredRequestBytes} bytes, over the ${MAX_DECLARED_REQUEST_BYTES} byte request budget`
        )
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

      // This edition accepts user credentials on admin routes. Never silently
      // substitute a browser session for a hosted token or MCP key.
      if (shouldCheckAuthorization && pathname.includes('/admin/') && (
        ctx.request.headers.has('x-edgecms-content-token') ||
        ctx.request.headers.has('x-edgecms-admin-token') ||
        ctx.request.headers.has('x-edgecms-api-key')
      )) {
        ctx.set.status = 401
        return createErrorEnvelope('UNAUTHORIZED', 'User authentication required')
      }

      const jwtStep = await checkAccessJwt(ctx.request, typedEnv, shouldCheckAuthorization)
      if (!jwtStep.ok) {
        // Forged/expired token: charge the anonymous caller bucket before
        // the rejection (identical key to the onRequest pre-charge), or
        // the 401 path stays free no matter how many tokens are tried.
        // Pre-charged requests already paid this key — never charge twice.
        if (!preChargedAnonymous.has(ctx.request) && shouldRateLimitRequest(pathname)) {
          const category = getRateLimitCategory(pathname, method)
          const policy = await resolveRateLimitPolicy(tenantSlug, category, resolveTenantRateLimit)
          const rate = await consumeRateLimitDistributed(
            getRateLimitKey(
              pathname,
              method,
              undefined,
              tenantSlug,
              ctx.request.headers.get('cf-connecting-ip') ?? undefined
            ),
            {
              kv: typedEnv.CACHE,
              windowMs: policy.windowMs,
              limit: policy.limit,
              source: ctx,
            }
          )
          if (!rate.allowed) {
            return rejectRequest(
              ctx.set,
              rateLimitFailure({ scope: 'caller', resetAt: rate.resetAt }, category, policy, undefined)
            )
          }
        }
        return rejectRequest(ctx.set, jwtStep.failure)
      }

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
          skipCaller:
            preValidationCharged.has(ctx.request) ||
            (!identity.actorId && preChargedAnonymous.has(ctx.request)),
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
