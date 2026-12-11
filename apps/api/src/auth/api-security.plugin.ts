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
import { requiresAuthorizationCheck, authorizeApiRequest } from './authorization'
import { parseAccessClaims, validateRequestJwt, type AccessTokenClaims } from './jwt'
import { resolveFastPathActor, type FastPathActor } from './access-token-guard'
import { requiresCsrf, requiresCsrfForRequest, validateCsrfToken } from './csrf.middleware'
import {
  consumeRateLimitDistributed,
  getRateLimitKey,
  getRateLimitPolicy,
  resolveRateLimitClientIdentity,
} from './rate-limit.middleware'
import {
  type ActorRole,
  type TenantActorRole,
  resolveActorSessionDetails,
  resolveTenantRoleForActor,
} from './rbac'
import { rbacService } from './rbac.service'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from './super-admin'
import { createDb } from '@/database/db'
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

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

// Builtin tenant-role names (mirror access-token-guard.asFastPathTenantRole):
// deny-recheck parity treats these as final-deny on both credential paths.
const BUILTIN_ROLE_NAMES = new Set(['viewer', 'member', 'editor', 'admin', 'owner'])
/** Freshness window for the L1 memory rate-limit bucket on safe public paths. */
const PUBLIC_SAFE_L1_TTL_MS = 5_000

/**
 * Global ceiling for DECLARED request sizes on mutating API routes, refused
 * in `onRequest` before Elysia parses (buffers) the body. It must stay above
 * the asset upload wire budget (encoded 25 MiB hard ceiling ≈ 34.96 MB) so
 * legitimate uploads pass; the upload/import route gates enforce their
 * tighter budgets and fail closed when no length is declared at all.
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
 * Requests that Elysia rejects before `onBeforeHandle` — a body that fails the
 * route schema (422), a wrong content type (415) — never reach the limiter, and
 * the JWT-failure branch used to return before it too. Each of those was a free
 * request: a client could flood malformed payloads or forged tokens forever
 * without ever seeing a 429. Actorless paths are therefore charged in
 * `onRequest`, on exactly the key and policy the limiter would have used for
 * them, and `onBeforeHandle` skips its own charge so a request still pays once.
 *
 * `isActorlessPath` is the whole safety argument for the SKIP: only where no
 * actor can be resolved is the bucket key provably IP-based, so marking the
 * request pre-charged (skip the `onBeforeHandle` charge entirely) cannot merge
 * two identities. On actor-resolvable paths (`/api/me`, every admin surface)
 * the authoritative key depends on the actor, which is unknowable before the
 * body is even parsed — charging ONLY there would replace per-user ledgers
 * with one shared IP ledger, so those paths keep their `onBeforeHandle`
 * actor-keyed charge.
 *
 * Credentialed actor-path requests additionally pay the anonymous bucket in
 * `onRequest` (W4-01): a forged-cookie/bearer flood otherwise pays session
 * resolution (and JWT verification downstream) on EVERY request before any
 * 429 can fire. The anonymous charge is an ADDITIONAL flood gate, never a
 * substitute: `preChargedAnonymous` only suppresses the two later charges
 * that would address the identical anonymous key (the JWT-failure branch and
 * the unresolved-actor limiter charge), so each bucket still pays exactly
 * once per request and honest clients keep their full actor-keyed budget.
 *
 * OPTIONS is exempt: the preflight is answered from env-derived config with no
 * I/O and no body.
 */
const preValidationCharged = new WeakMap<Request, true>()

/**
 * Requests already charged on the ANONYMOUS key by `onRequest` while their
 * actor key is not yet knowable (credentialed actor-path requests, W4-01).
 * Suppresses only the later charges that would hit that identical key.
 */
const preChargedAnonymous = new WeakMap<Request, true>()

/** True when no code path can attach an actor to this request. */
function isActorlessPath(pathname: string, method: string): boolean {
  return !shouldResolveActorSession(pathname, method)
}

/**
 * Charge the anonymous (IP/hint-keyed) bucket for `pathname`. Identical
 * arguments to the `onBeforeHandle` limiter with `actorId` unset, so both call
 * sites address the same ledger rather than minting a second one.
 */
async function consumeAnonymousBucket(options: {
  request: Request
  pathname: string
  method: string
  workerEnv: Env
  source: unknown
}): Promise<{ allowed: boolean }> {
  const { clientIp, clientHint } = resolveRateLimitClientIdentity(options.request.headers)
  const policy = getRateLimitPolicy(options.pathname, options.method)
  const isSafePublicRequest =
    SAFE_METHODS.has(options.method.toUpperCase()) &&
    !requiresAuthorizationCheck(options.pathname, options.method)
  return consumeRateLimitDistributed(
    getRateLimitKey(
      options.pathname,
      options.method,
      undefined,
      extractTenantSlug(options.pathname),
      clientIp,
      clientHint
    ),
    {
      kv: options.workerEnv.CACHE,
      windowMs: policy.windowMs,
      limit: policy.limit,
      failureMode: policy.failureMode,
      source: options.source,
      l1TtlMs: isSafePublicRequest ? PUBLIC_SAFE_L1_TTL_MS : undefined,
    }
  )
}

function hasRequestPayload(request: Request): boolean {
  // DELETE can carry a body too (sync/REST clients may send one); excluding it
  // skipped both the 411 and the 413 gates below (W5-01 P1).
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

/**
 * The OpenAPI document enumerates every admin and tenant route with its
 * parameters and auth scheme, so it is a roadmap for attackers. It is served
 * only on explicit opt-in: exposing a public route is a deploy decision, and
 * keying it to the dev marker would publish the map from a production worker
 * that merely has ENVIRONMENT=development left in it.
 */
function isApiDocsPath(pathname: string): boolean {
  return pathname === '/api/docs' || pathname.startsWith('/api/docs/')
}

function apiDocsExposed(workerEnv: Partial<Env> | undefined): boolean {
  return parseBooleanEnv(workerEnv?.API_DOCS)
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
  hstsHeader?: string | null | (() => string | null | undefined)
  resolveAllowedCorsOrigin: (request: Request, pathname: string) => Promise<string | null>
}

/**
 * Elysia plugin for API security, CORS, rate limiting, and RBAC authorization.
 */
export function createApiSecurityGuardPlugin(options: ApiSecurityGuardOptions) {
  const { hstsHeader, resolveAllowedCorsOrigin } = options

  return new Elysia({ name: 'api-security-guard' })
    .onRequest(async (ctx) => {
      const { request, set } = ctx
      const url = getRequestUrl(request)
      const pathname = url.pathname
      const headers = set.headers as MutableHeaders
      applyApiSecurityHeaders(headers, pathname)
      const resolvedHstsHeader = typeof hstsHeader === 'function' ? hstsHeader() : hstsHeader
      if (resolvedHstsHeader && url.protocol === 'https:') {
        headers['Strict-Transport-Security'] = resolvedHstsHeader
      }
      // Charged before the content-type gate below and before Elysia parses or
      // validates anything: those rejections are the cheapest abuse surface.
      const actorlessPath = isActorlessPath(pathname, request.method)
      // Credential presence is what makes session resolution (and, on
      // authorized paths, JWT verification) expensive; credential-free
      // actor-path requests resolve to no actor cheaply and are charged
      // once, later, on the unresolved-actor key as before.
      const credentialedRequest =
        request.headers.has('authorization') || request.headers.has('cookie')
      if (
        shouldRateLimitRequest(pathname) &&
        request.method !== 'OPTIONS' &&
        (actorlessPath || credentialedRequest)
      ) {
        const rate = await consumeAnonymousBucket({
          request,
          pathname,
          method: request.method,
          workerEnv: env as Env,
          source: ctx,
        })
        if (!rate.allowed) {
          set.status = 429
          return createErrorEnvelope('RATE_LIMITED', 'Too many requests')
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
        // W5-01 P1: a streamed body carrying NEITHER Content-Length NOR
        // Transfer-Encoding also has no declared length and must fail closed;
        // gating on header presence let it buffer unbounded past both gates.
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
      // Elysia parses (buffers) them. Payload requests without a declared
      // length were already refused with 411 above, so reaching here with a
      // payload implies a parseable declared length.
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
      const allowedOrigin = await resolveAllowedCorsOrigin(ctx.request, pathname)
      if (allowedOrigin) {
        setCorsHeaders(ctx.set.headers as MutableHeaders, allowedOrigin)
      }

      const method = ctx.request.method
      const tenantSlug = extractTenantSlug(pathname)
      const typedEnv = env as Env
      if (isApiDocsPath(pathname) && !apiDocsExposed(typedEnv)) {
        ctx.set.status = 404
        return createErrorEnvelope('NOT_FOUND', 'Not found')
      }
      const shouldCheckAuthorization = requiresAuthorizationCheck(pathname, method)

      let accessClaims: AccessTokenClaims | undefined
      if (shouldCheckAuthorization) {
        const jwtValidation = await validateRequestJwt(ctx.request, {
          secret: typedEnv.JWT_HS256_SECRET,
          issuer: typedEnv.JWT_ISSUER,
          audience: typedEnv.JWT_AUDIENCE,
          required: parseBooleanEnv(typedEnv.JWT_REQUIRED_FOR_ADMIN),
        })
        if (!jwtValidation.valid) {
          // A forged or expired token is credential-free traffic wearing a
          // header. Charge the same anonymous bucket before the rejection, or
          // the 401 path stays free no matter how many tokens are tried.
          // Requests pre-charged in `onRequest` (W4-01) already paid this
          // identical key — charging again would halve the honest budget.
          if (!preChargedAnonymous.has(ctx.request)) {
            const rate = await consumeAnonymousBucket({
              request: ctx.request,
              pathname,
              method,
              workerEnv: typedEnv,
              source: ctx,
            })
            if (!rate.allowed) {
              ctx.set.status = 429
              return createErrorEnvelope('RATE_LIMITED', 'Too many requests')
            }
          }
          ctx.set.status = 401
          return createErrorEnvelope(jwtValidation.code, jwtValidation.message)
        }
        if (jwtValidation.payload) {
          accessClaims = parseAccessClaims(jwtValidation.payload)
        }
      }

      // Stateless fast path: valid RBAC claims skip session + membership D1 reads.
      // Session-auth endpoints (/api/me) always use the session source of truth.
      // A stale token is rejected with TOKEN_STALE (never silently downgraded
      // to DB) so demotions take effect and the client refreshes promptly.
      let fastActor: FastPathActor | undefined
      if (accessClaims && shouldCheckAuthorization && !isSessionAuthPath(pathname)) {
        try {
          const fastResult = await resolveFastPathActor({
            claims: accessClaims,
            tenantSlug,
            kv: typedEnv.CACHE,
          })
          if (fastResult.kind === 'stale') {
            ctx.set.status = 401
            return createErrorEnvelope(
              'TOKEN_STALE',
              'Access token is stale; refresh and retry'
            )
          }
          fastActor = fastResult.kind === 'hit' ? fastResult.actor : undefined
          if (fastActor) {
            setCachedFastActor(ctx.request, fastActor, tenantSlug)
          }
        } catch (err) {
          logger.warn('fast_path_resolution_failed', {
            error: err instanceof Error ? err.message : String(err),
          })
          fastActor = undefined
        }
      }

      let actorId: string | undefined = fastActor?.actorId
      let actorRole: ActorRole | undefined = fastActor?.actorRole
      let actorSessionRoleRaw: string | undefined
      let actorUserRoleRaw: string | undefined
      let actorEmail: string | undefined = fastActor?.actorEmail
      // Kept adjacent to actorEmail: the allowlist grant is worthless without it,
      // so neither value is ever carried alone. Fast path reads the minted `ev`
      // claim, session path reads `user.emailVerified`; both are fail-closed
      // (absent evidence === not verified) inside isSuperAdminEmail.
      let actorEmailVerified: boolean | undefined = fastActor?.emailVerified
      if (!fastActor && shouldResolveActorSession(pathname, method)) {
        try {
          const actor = await resolveActorSessionDetails(ctx.request)
          actorId = actor.actorId
          actorRole = actor.actorRole
          actorSessionRoleRaw = actor.actorSessionRoleRaw
          actorUserRoleRaw = actor.actorUserRoleRaw
          actorEmail = actor.actorEmail
          actorEmailVerified = actor.actorEmailVerified
        } catch (err) {
          logger.warn('actor_session_resolution_failed', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      // Credential-free requests were already charged in onRequest against this
      // same key (actorId is unset by definition when no credential was sent);
      // charging again here would halve every anonymous budget. Credentialed
      // actor-path requests pre-charged anonymously in onRequest (W4-01) skip
      // only while the actor stayed unresolved — the key is then identical.
      // A resolved actor still pays the actor-keyed charge below in full.
      const alreadyChargedAnonymousKey =
        !actorId && preChargedAnonymous.has(ctx.request)
      if (
        shouldRateLimitRequest(pathname) &&
        !preValidationCharged.has(ctx.request) &&
        !alreadyChargedAnonymousKey
      ) {
        const { clientIp, clientHint } = resolveRateLimitClientIdentity(ctx.request.headers)
        const rateLimitPolicy = getRateLimitPolicy(pathname, method)
        // Safe-method public paths (no authorization requirement) are often
        // CDN-cacheable; a short-TTL L1 bucket avoids a blocking KV get per
        // request. Unsafe methods and authorized surfaces keep distributed KV.
        const isSafePublicRequest =
          SAFE_METHODS.has(method.toUpperCase()) && !shouldCheckAuthorization
        const rate = await consumeRateLimitDistributed(
          getRateLimitKey(pathname, method, actorId, tenantSlug, clientIp, clientHint),
          {
            kv: typedEnv.CACHE,
            windowMs: rateLimitPolicy.windowMs,
            limit: rateLimitPolicy.limit,
            failureMode: rateLimitPolicy.failureMode,
            source: ctx,
            l1TtlMs: isSafePublicRequest ? PUBLIC_SAFE_L1_TTL_MS : undefined,
          }
        )
        if (!rate.allowed) {
          ctx.set.status = 429
          return createErrorEnvelope('RATE_LIMITED', 'Too many requests')
        }
      }

      if (
        requiresCsrfForRequest(ctx.request, pathname, method) &&
        !(await validateCsrfToken(ctx.request, typedEnv.BETTER_AUTH_SECRET!))
      ) {
        ctx.set.status = 403
        return createErrorEnvelope('CSRF_REQUIRED', 'Invalid or missing CSRF token')
      }

      if (shouldCheckAuthorization) {
        const superAdminEmails = parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
        let tenantId: string | undefined = fastActor?.tenantId
        let tenantRole: TenantActorRole | undefined = fastActor?.tenantRole
        let fastCustomRole: string | undefined = fastActor?.customTenantRole
        const db = actorId && tenantSlug ? createDb(typedEnv.DB) : undefined

        if (fastActor && tenantSlug && !tenantId) {
          // Global-only token on a tenant route: fall back to DB for membership.
          fastCustomRole = undefined
          tenantId = undefined
          tenantRole = undefined
        }

        if ((!fastActor || (tenantSlug && !tenantId)) && actorId && tenantSlug && db) {
          let tenantPromise = getCachedTenant(ctx.request, tenantSlug)
          if (!tenantPromise) {
            tenantPromise = tenantsService
              .findByIdOrSlug(db, tenantSlug)
              .then((r) => (r.success ? r.data : undefined))
            setCachedTenant(ctx.request, tenantSlug, tenantPromise)
          }
          const tenantObj = await tenantPromise
          tenantId = tenantObj?.id

          let rolePromise = getCachedMembership(ctx.request, actorId, tenantSlug)
          if (!rolePromise) {
            rolePromise = resolveTenantRoleForActor(typedEnv.DB, actorId, tenantSlug).then(
              (r) => r ?? null
            )
            setCachedMembership(ctx.request, actorId, tenantSlug, rolePromise)
            if (tenantId) {
              setCachedMembership(ctx.request, actorId, tenantId, rolePromise)
            }
          }
          const roleResult = await rolePromise
          tenantRole = roleResult ? (roleResult as TenantActorRole) : undefined
        }

        const principal = {
          actorId,
          actorRole,
          tenantRole,
          isSuperAdmin:
            fastActor?.isSuperAdminByToken === true ||
            hasSuperAdminRole(actorSessionRoleRaw) ||
            hasSuperAdminRole(actorUserRoleRaw),
          // SUPER_ADMIN_EMAILS grants manage:all with no tenant scope, so it is
          // accepted only for an address the account has proven it controls.
          isSuperAdminByEmail: isSuperAdminEmail(
            { email: actorEmail, emailVerified: actorEmailVerified },
            superAdminEmails
          ),
        }

        let authorization = authorizeApiRequest({ pathname, method, principal })
        if (!authorization.allowed && authorization.code === 'FORBIDDEN' && tenantId && db) {
          // DB permissions are additive grants over role abilities. A deny from
          // role claims alone may still be allowed by a custom grant, so fetch
          // once and re-evaluate. Custom role names always need this lookup;
          // the common allow case stays at zero D1 reads.
          // Parity (W5-02 P3): recheck CUSTOM roles only, on BOTH credential
          // paths. Builtin seed permissions never grant the gate subjects,
          // so a builtin recheck is 2 wasted D1 reads — and the old split
          // (session rechecked builtins, fast path skipped) made the same
          // principal's decision depend on credential type when legacy
          // gate-subject rows existed. Legacy rows stay honored for custom
          // roles; builtin denies are final on both paths.
          const sessionCustomRole =
            !fastActor && tenantRole && !BUILTIN_ROLE_NAMES.has(tenantRole)
              ? tenantRole
              : undefined
          const roleForPerms = fastCustomRole ?? sessionCustomRole
          if (roleForPerms) {
            const permissionsResult = await rbacService.getEffectivePermissions(
              db,
              tenantId,
              roleForPerms
            )
            if (permissionsResult.success) {
              authorization = authorizeApiRequest({
                pathname,
                method,
                principal,
                customPermissions: permissionsResult.data,
              })
            }
          }
        }
        if (!authorization.allowed) {
          ctx.set.status = authorization.status
          return createErrorEnvelope(authorization.code, authorization.message)
        }
      }
    })
}
