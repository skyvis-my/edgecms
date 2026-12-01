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
/** Freshness window for the L1 memory rate-limit bucket on safe public paths. */
const PUBLIC_SAFE_L1_TTL_MS = 5_000

/**
 * Requests that Elysia rejects before `onBeforeHandle` — a body that fails the
 * route schema (422), a wrong content type (415) — never reach the limiter, and
 * the JWT-failure branch used to return before it too. Each of those was a free
 * request: a client could flood malformed payloads or forged tokens forever
 * without ever seeing a 429. Actorless paths are therefore charged in
 * `onRequest`, on exactly the key and policy the limiter would have used for
 * them, and `onBeforeHandle` skips its own charge so a request still pays once.
 *
 * `isActorlessPath` is the whole safety argument: only where no actor can be
 * resolved is the bucket key provably IP-based, so moving the charge earlier
 * cannot merge two identities. On actor-resolvable paths (`/api/me`, every
 * admin surface) the key depends on the actor, which is unknowable before the
 * body is even parsed — charging there would replace per-user ledgers with one
 * shared IP ledger. Those paths keep the `onBeforeHandle` charge, and are also
 * covered on the rejection that happens inside the hook (the JWT branch below).
 *
 * OPTIONS is exempt: the preflight is answered from env-derived config with no
 * I/O and no body.
 */
const preValidationCharged = new WeakMap<Request, true>()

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
      if (
        shouldRateLimitRequest(pathname) &&
        request.method !== 'OPTIONS' &&
        isActorlessPath(pathname, request.method)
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
        preValidationCharged.set(request, true)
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
      // charging again here would halve every anonymous budget.
      if (shouldRateLimitRequest(pathname) && !preValidationCharged.has(ctx.request)) {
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
          const roleForPerms = fastCustomRole ?? (!fastActor ? tenantRole : undefined)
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
