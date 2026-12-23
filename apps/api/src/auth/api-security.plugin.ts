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
import { requiresCsrf, requiresCsrfForRequest, validateCsrfToken } from './csrf.middleware'
import {
  consumeRateLimitDistributed,
  DEFAULT_RATE_LIMIT_POLICIES,
  getRateLimitCategory,
  forwardedClientHint,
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
  asActorRole,
  resolveActorSessionDetails,
  resolveFreshGlobalRole,
  resolveTenantMembershipForActor,
} from './rbac'
import { rbacService } from './rbac.service'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from './super-admin'
import { isSuperAdminMissingMfa, MFA_REQUIRED_CODE, MFA_REQUIRED_MESSAGE } from './mfa'
import { createDb } from '@/database/db'
import { usersRepository } from '@/users/users.repository'
import { hasValidMcpApiKey, isMcpMountPath } from '@/mcp/mcp-auth'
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

/**
 * R23 P1-01: actual-size gate on the PARSED body. Declared Content-Length
 * is attacker-controlled — a lying small CL (or CL=0 with a stream body)
 * previously sailed past the onRequest gates while Elysia buffered the
 * full body and the handler ran. The parsed value is sized in
 * onBeforeHandle (before JWT/handler): FormData uploads are skipped
 * (their routes enforce tighter caps). Serialized length is a lower
 * bound on wire bytes (min 1 byte/code unit), so length > cap is exact;
 * the last-mile band measures exact UTF-8 bytes. Clone-tee wire
 * measurement was tried and deadlocks under Bun stream teeing; true
 * wire enforcement needs an entry-boundary transform (tracked residual).
 */
function parsedBodyExceedsLimit(body: unknown): boolean {
  if (body === null || body === undefined) return false
  if (typeof FormData !== 'undefined' && body instanceof FormData) return false
  let serialized: string
  try {
    serialized = typeof body === 'string' ? body : (JSON.stringify(body) ?? '')
  } catch {
    return false
  }
  if (serialized.length > MAX_DECLARED_REQUEST_BYTES) return true
  if (serialized.length * 3 <= MAX_DECLARED_REQUEST_BYTES) return false
  return new TextEncoder().encode(serialized).byteLength > MAX_DECLARED_REQUEST_BYTES
}


function hasRequestPayload(request: Request): boolean {
  // DELETE can carry a body too; excluding it skipped the 411/413 gates (W5-01 P1).
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method.toUpperCase())) {
    return false
  }
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsed = Number(contentLength)
    // R23 P1-01: a declared 0 must not skip the gates when a stream body
    // is actually present (lying CL). Positive declarations count; zero
    // falls through to the stream-presence check below.
    if (Number.isFinite(parsed) && parsed > 0) {
      return true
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
  // R21 P3-04 (MAIN parity): /api/me/tenants is a self-service identity
  // read like /api/me — without it, requests pre-charge to the shared
  // anonymous bucket and skip the actor charge.
  return pathname === '/api/me' || pathname === '/api/me/tenants' || isBootstrapAuthPath(pathname)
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

const BUILTIN_TENANT_ROLE_NAMES = new Set(['viewer', 'member', 'editor', 'admin', 'owner'])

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
    setCorsHeaders(headers, allowedOrigin, { isPreflight: false })
  }
}

function usesMcpApiKey(
  request: Request,
  method: string,
  pathname: string,
  typedEnv: Env
): boolean {
  return method === 'POST' && isMcpMountPath(pathname) && hasValidMcpApiKey(request, typedEnv)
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
  const clientHint = forwardedClientHint(input.request.headers)
  const rate = input.skipCaller
    ? undefined
    : await consumeRateLimitDistributed(
        getRateLimitKey(input.pathname, input.method, input.actorId, input.tenantSlug, clientIp, clientHint),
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
  if (!requiresCsrfForRequest(request, pathname, method)) return undefined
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
}): Promise<{ tenantId?: string; tenantRole?: TenantActorRole; permissionRoleName?: string }> {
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
    // R9 P1-07: cache the raw permission role name (custom included).
    rolePromise = resolveTenantMembershipForActor(input.d1, input.actorId, input.tenantSlug).then(
      (r) => r?.permissionRoleName ?? null
    )
    setCachedMembership(input.request, input.actorId, input.tenantSlug, rolePromise)
    if (tenantId) {
      setCachedMembership(input.request, input.actorId, tenantId, rolePromise)
    }
  }
  const roleResult = await rolePromise
  const builtin = roleResult && BUILTIN_TENANT_ROLE_NAMES.has(roleResult)
  return {
    tenantId,
    tenantRole: builtin ? (roleResult as TenantActorRole) : undefined,
    permissionRoleName: roleResult ?? undefined,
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
    // R9 P1-07: surface non-builtin permission role names to the recheck.
    if (membership.permissionRoleName && !BUILTIN_TENANT_ROLE_NAMES.has(membership.permissionRoleName)) {
      customTenantRole = membership.permissionRoleName
    }
  }

  return { tenantId, tenantRole, customTenantRole }
}

function buildAuthorizationPrincipal(input: {
  fastActor: FastPathActor | undefined
  identity: ActorIdentity
  tenantRole: TenantActorRole | undefined
  superAdminEmails: string[]
  // R9 P2-27: fresh D1 role, only read when the cookie-cached session
  // claimed super-admin; a defined value overrides the cached claim.
  freshUserRoleRaw?: string
  // R16 P1: true when a privileged claim was fresh-verified this request;
  // the fresh verdict (including failed/missing) is then authoritative.
  freshRoleVerified?: boolean
}): AuthorizationPrincipal {
  return {
    actorId: input.identity.actorId,
    actorRole: input.identity.actorRole,
    tenantRole: input.tenantRole,
    // R10 P2-04 (MAIN parity): claimed-but-unverified fails closed.
    isSuperAdmin: input.freshRoleVerified
      ? hasSuperAdminRole(input.freshUserRoleRaw)
      : input.fastActor?.isSuperAdminByToken === true ||
        (input.freshUserRoleRaw !== undefined
          ? hasSuperAdminRole(input.freshUserRoleRaw)
          : false),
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

  // R21 P1-01 (MAIN parity): DB permissions recheck CUSTOM roles only, on
  // both credential paths. The old session fallback to the builtin
  // tenantRole let a legacy gate-subject row on a builtin role grant
  // tenant-admin mutation to a session viewer while the same user via
  // bearer was denied; MAIN final-denies builtin denies on both paths.
  const claimedCustomRole = input.access.customTenantRole
  const roleForPerms =
    claimedCustomRole && !BUILTIN_TENANT_ROLE_NAMES.has(claimedCustomRole)
      ? claimedCustomRole
      : undefined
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
  // R19 P1-02 (SAAS parity): when a privileged claim was fresh-verified
  // this request, the fresh role (failed/missing read included) is the
  // MFA input — claimed roles let a promoted super-admin skip MFA and
  // a demoted one get blocked for the wrong reason.
  freshUserRoleRaw?: string
  freshRoleVerified?: boolean
}): GuardFailure | undefined {
  const superAdminMissingMfa = isSuperAdminMissingMfa(
    {
      email: input.identity.actorEmail,
      emailVerified: input.identity.emailVerified,
      userRole: input.freshRoleVerified
        ? input.freshUserRoleRaw
        : input.fastActor?.isSuperAdminByToken
          ? 'superadmin'
          : input.identity.actorUserRoleRaw,
      sessionRole: input.freshRoleVerified
        ? input.freshUserRoleRaw
        : input.identity.actorSessionRoleRaw,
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

  // R16 P1 (MAIN parity): R9 verified only super-admin claims; extend to
  // every privileged claim (editor/admin) on the session path, and to
  // fast-path claims on GLOBAL routes (tenant fast path stays zero-D1:
  // tenantRole is rv/pv-fenced and the global claim is unused there).
  const sessionClaimsPrivileged =
    !input.fastActor &&
    (input.identity.actorRole === 'editor' ||
      input.identity.actorRole === 'admin' ||
      hasSuperAdminRole(input.identity.actorSessionRoleRaw) ||
      hasSuperAdminRole(input.identity.actorUserRoleRaw))
  // R17 P1-03: super-admin token claims verify even on tenant mounts
  // (the zero-D1 exemption covers tenantRole authority, never SA).
  const fastSaClaim =
    !!input.fastActor &&
    (input.fastActor.isSuperAdminByToken === true || hasSuperAdminRole(input.fastActor.actorRole))
  const fastClaimsPrivileged =
    !!input.fastActor &&
    (!input.tenantSlug || fastSaClaim) &&
    (input.fastActor.isSuperAdminByToken === true ||
      input.fastActor.actorRole === 'editor' ||
      input.fastActor.actorRole === 'admin')
  const freshRoleVerified = (sessionClaimsPrivileged || fastClaimsPrivileged) && !!input.identity.actorId
  const freshUserRoleRaw = freshRoleVerified
    ? await resolveFreshGlobalRole(createDb(input.typedEnv.DB), input.identity.actorId!)
    : undefined
  if (freshRoleVerified) {
    if (freshUserRoleRaw !== undefined) {
      const freshActorRole = asActorRole(freshUserRoleRaw)
      if (freshActorRole) input.identity.actorRole = freshActorRole
    } else {
      input.identity.actorRole = 'viewer'
    }
  }

  const principal = buildAuthorizationPrincipal({
    fastActor: input.fastActor,
    identity: input.identity,
    tenantRole: access.tenantRole,
    superAdminEmails,
    freshUserRoleRaw,
    freshRoleVerified,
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
    freshUserRoleRaw,
    freshRoleVerified,
  })
}

/**
 * The OpenAPI document enumerates every admin and tenant route, so it is a
 * roadmap for attackers. Served only on explicit opt-in (MAIN parity):
 * `API_DOCS=true` in the worker env.
 */
function isApiDocsPath(pathname: string): boolean {
  return pathname === '/api/docs' || pathname.startsWith('/api/docs/')
}

function apiDocsExposed(workerEnv: Partial<Env> | undefined): boolean {
  return parseBooleanEnv(workerEnv?.API_DOCS)
}

/**
 * R8 P1#12 (MAIN parity): Idempotency-Key replay dedup for offline
 * httpMutations. Short-circuit runs AFTER CSRF + authorization; store
 * runs in onAfterHandle (small JSON outcomes, 24h). Fail-open on KV trouble.
 */
const HTTP_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60
const HTTP_IDEMPOTENCY_MAX_BODY_BYTES = 32 * 1024

function httpIdempotencyKeyFrom(request: Request): string | null {
  const raw = request.headers.get('idempotency-key')?.trim()
  if (!raw || raw.length < 8 || raw.length > 128) return null
  return /^[A-Za-z0-9._:-]+$/.test(raw) ? raw : null
}

async function httpIdempotencyScopedKey(
  method: string,
  pathname: string,
  key: string,
  actorId: string | undefined,
  tenantSlug: string | undefined,
  bodyDigest: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      `${method}\n${pathname}\n${actorId ?? 'anon'}\n${tenantSlug ?? ''}\n${bodyDigest}\n${key}`
    )
  )
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return `httpidem:${hex}`
}

/**
 * R20 P1-01/P2-09: scoped store keys are computed once at the replay
 * check (post-authz, actor resolved) and stashed per Request; the
 * global afterHandle stores only stashed keys, so replay/store key
 * symmetry holds by construction and no unscoped key can be stored.
 */
const httpIdempotencyKeyStash = new WeakMap<Request, string>()

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Body material for the scoped key. The raw stream is already consumed
 * by body parsing at beforeHandle time, so JSON-like bodies digest the
 * parsed value (Elysia caches it for the handler); other content types
 * (raw uploads/PUTs) digest request metadata instead of touching the
 * stream the handler still needs.
 */
async function httpIdempotencyBodyDigest(
  request: Request,
  parsedBody: unknown
): Promise<string | null> {
  const contentType = request.headers.get('content-type') ?? ''
  if (
    contentType.includes('application/json') ||
    contentType.includes('application/x-www-form-urlencoded') ||
    contentType.includes('text/plain')
  ) {
    try {
      // R21 P2-01: hash the FULL material at any size. Collapsing >1MB
      // bodies to their length let two distinct equal-length payloads
      // under one key collide and replay without executing.
      const material = JSON.stringify(parsedBody ?? null)
      return await sha256Hex(material)
    } catch {
      return 'nobody'
    }
  }
  // R22 P3-18: a genuinely empty body (no content-type, nothing parsed)
  // digests the same 'null' material as JSON-empty — opting it out lost
  // idempotency for bodyless mutations for no safety gain.
  if (!contentType && (parsedBody === null || parsedBody === undefined)) {
    return sha256Hex('null')
  }
  // R21 P2-02: non-JSON-like bodies (multipart uploads, raw PUTs) have no
  // parsed value to digest and the stream is already consumed, so a
  // metadata-only digest collided for distinct equal-length payloads.
  // Returning null opts the request out of the HTTP store entirely:
  // nothing is stashed, replayed, or stored; the handler always runs
  // and engine-level idempotency still applies inside commands.
  return null
}

function isStorableResponseValue(value: unknown): boolean {
  if (value === null) return true
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') return true
  if (Array.isArray(value)) return true
  if (t === 'object') {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  }
  return false
}

function isIdempotencyEligibleMethod(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
}

export function createApiSecurityGuardPlugin(options: ApiSecurityGuardOptions) {
  const { hstsHeader, resolveAllowedCorsOrigin, resolveTenantRateLimit } = options

  return new Elysia({ name: 'api-security-guard' })
    .onRequest(async ({ request, set }) => {
      const url = getRequestUrl(request)
      const pathname = url.pathname
      const headers = set.headers as MutableHeaders
      applyApiSecurityHeaders(headers, pathname)
      // R26 #29: apply CORS here too — onRequest early returns (429/411/
      // 413/415) precede the onBeforeHandle CORS application and carried
      // no ACAO headers, so browsers surfaced opaque failures instead.
      const allowedOrigin = await resolveAllowedCorsOrigin(request, pathname)
      if (allowedOrigin) {
        setCorsHeaders(headers, allowedOrigin, { isPreflight: false })
      }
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
      // R25 A01: credential-free PAYLOAD floods on actor paths died free
      // at the 415 gate / Elysia body-schema validation (422) — neither
      // reaches the onBeforeHandle limiter. Payload methods carry no
      // resolvable actor without credentials; safe methods keep the
      // later actor-keyed charge (a shared pre-charge would merge
      // distinct per-user buckets).
      const payloadMethod = request.method !== 'GET' && request.method !== 'HEAD'
      if (
        shouldRateLimitRequest(pathname) &&
        request.method !== 'OPTIONS' &&
        (actorlessPath ||
          payloadMethod ||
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
            request.headers.get('cf-connecting-ip') ?? undefined,
            forwardedClientHint(request.headers)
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
        setCorsHeaders(set.headers as MutableHeaders, allowedOrigin, { isPreflight: true })
      } else {
        // R41 PE-119: a disallowed preflight (no CORS grants) must not
        // be publicly cacheable — a shared cache could serve this 204
        // to allowed origins. No-store + Vary Origin (residual of PE-3).
        set.headers['Cache-Control'] = 'no-store'
        set.headers['Vary'] = 'Origin'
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
      if (isApiDocsPath(pathname) && !apiDocsExposed(typedEnv)) {
        ctx.set.status = 404
        return createErrorEnvelope('NOT_FOUND', 'Not found')
      }
      const shouldCheckAuthorization =
        !usesMcpApiKey(ctx.request, method, pathname, typedEnv) &&
        requiresAuthorizationCheck(pathname, method)

      // R23 P1-01: actual-size gate on the parsed body (declared
      // Content-Length cannot be trusted — see parsedBodyExceedsLimit).
      if (
        isApiRequestPath(pathname) &&
        hasRequestPayload(ctx.request) &&
        parsedBodyExceedsLimit((ctx as { body?: unknown }).body)
      ) {
        logger.warn('request_actual_size_rejected', {
          budgetBytes: MAX_DECLARED_REQUEST_BYTES,
          stage: 'on_before_handle',
        })
        ctx.set.status = 413
        return createErrorEnvelope(
          'PAYLOAD_TOO_LARGE',
          `Request body exceeds ${MAX_DECLARED_REQUEST_BYTES} bytes`
        )
      }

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
              ctx.request.headers.get('cf-connecting-ip') ?? undefined,
              forwardedClientHint(ctx.request.headers)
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

      // R8 P1#12: replay short-circuit (post-CSRF + post-authorization).
      // R20 P1-01/P2-09: the key binds actor+tenant+body digest; the
      // scoped key is stashed for the global afterHandle store.
      if (shouldCheckAuthorization && isIdempotencyEligibleMethod(method)) {
        const idemKey = httpIdempotencyKeyFrom(ctx.request)
        if (idemKey && typedEnv.CACHE) {
          try {
            const bodyDigest = await httpIdempotencyBodyDigest(ctx.request, ctx.body)
            if (bodyDigest === null) return
            const storeKey = await httpIdempotencyScopedKey(
              method,
              pathname,
              idemKey,
              identity.actorId,
              tenantSlug,
              bodyDigest
            )
            httpIdempotencyKeyStash.set(ctx.request, storeKey)
            const hit = await typedEnv.CACHE.get(storeKey, 'text')
            if (hit) {
              const parsed = JSON.parse(hit) as { status: number; body: string }
              // Served from store: drop the stash so the afterHandle
              // does not re-store the replayed outcome.
              httpIdempotencyKeyStash.delete(ctx.request)
              ctx.set.status = parsed.status
              return JSON.parse(parsed.body)
            }
          } catch {
            // Fail open: dedup trouble must never break the mutation path.
          }
        }
      }
    })
    .onAfterHandle('global', async (rawCtx) => {
      // R8 P1#12 / R20 P1-01: remember the outcome of headered mutations
      // for replay. 'global' scope is required — the local hook never
      // fired for parent-mounted routes, so the store silently never
      // wrote; the value rides `responseValue` at global scope. Only
      // stashed post-authz keys store (actor+tenant+body scoped), and
      // only 2xx outcomes — a stored 4xx replayed for 24h would wedge
      // legitimate retries (R20 P2-09). Fail open on any trouble.
      const ctx = rawCtx as unknown as {
        request: Request
        responseValue: unknown
        set: { status?: unknown }
      }
      try {
        const request = ctx.request
        const method = request.method
        if (!isIdempotencyEligibleMethod(method)) return
        const storeKey = httpIdempotencyKeyStash.get(request)
        if (!storeKey) return
        httpIdempotencyKeyStash.delete(request)
        const typedEnv = env as Env
        if (!typedEnv.CACHE) return
        const status = (ctx.set.status as number | undefined) ?? 200
        if (status < 200 || status >= 300) return
        if (!isStorableResponseValue(ctx.responseValue)) return
        const body = JSON.stringify(ctx.responseValue)
        if (body === undefined) return
        if (new TextEncoder().encode(body).byteLength > HTTP_IDEMPOTENCY_MAX_BODY_BYTES) return
        await typedEnv.CACHE.put(storeKey, JSON.stringify({ status, body }), {
          expirationTtl: HTTP_IDEMPOTENCY_TTL_SECONDS,
        })
      } catch {
        // Fail open (see onBeforeHandle note).
      }
    })
}
