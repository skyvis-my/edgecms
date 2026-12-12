import { env } from 'cloudflare:workers'
import { openapi } from '@elysia/openapi'
import { Elysia } from 'elysia'
import {
  createWarmCacheBudget,
  PUBLIC_WARM_COLLECTION_BUDGET,
  warmPublicCache,
} from '@/cache/cache-warming'
import { betterAuthPlugin, handleBetterAuth } from '@/auth/auth.middleware'
import {
  ACCESS_TOKEN_DEFAULT_TTL_SECONDS,
  createAccessToken,
  parseAccessClaims,
  validateRequestJwt,
} from '@/auth/jwt'
import {
  authorizeApiRequest,
  type AuthorizationPrincipal,
} from '@/auth/authorization'
import { rbacService } from '@/auth/rbac.service'
import {
  getAuthRevision,
  getGlobalAuthRevision,
  getPermissionRevision,
} from '@/auth/auth-revision'
import { resolveActorSessionDetails, resolveTenantRoleForActor, type TenantActorRole } from '@/auth/rbac'
import {
  createSignedCsrfToken,
  formatCsrfCookieHeader,
} from '@/auth/csrf.middleware'
import { rbacController } from '@/auth/rbac.controller'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { ensureUserHasOnboardingTenant } from '@/bootstrap/onboarding-tenant'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'
import { collectionsRepository } from '@/collections/collections.repository'
import { createDb } from '@/database/db'
import type { Env } from '@/env'
import {
  buildAnonymousHealthSummary,
  getCachedHealthStatus,
  peekCachedHealthStatus,
  type HealthStatus,
} from '@/health'
import {
  createMetricsRegistry,
  defaultMetricsRegistry,
  incrementMetric,
  renderPrometheusText,
  type MetricSink,
  type MetricsRegistry,
} from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { attachAnalyticsEngineSink } from '@/observability/analytics-engine'
import { getOrCreateRequestId } from '@/observability/tracing'
import { getRequestUrl } from '@/shared/utils/request-url'
import {
  createLoadedPluginRoutesController,
  getPluginRuntimeForRegistry,
  type PluginRuntime,
  reloadConfiguredPlugins,
} from '@/plugins/plugin-loader'
import { type PluginRegistry, pluginRegistry } from '@/plugins/plugin-registry'
import { parsePluginHookTimeoutMs } from '@/runtime/bootstrap'
import { createPluginsController, pluginsController } from '@/plugins/plugins.controller'
import { publicService } from '@/public/public.service'
import { applyPublicAssetFormatAliases } from '@/public/public-assets-path-normalizer'
import { tenantMiddleware } from '@/tenants/tenant.middleware'
import { tenantsService } from '@/tenants/tenants.service'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { applyTenantPathAliases } from '@/tenants/tenant-path-normalizer'
import { tenantsController } from '@/tenants/tenants.controller'
import { usersRepository } from '@/users/users.repository'
import { API_VERSION } from '@/version'
import {
  buildHstsHeader,
  getAdminCorsAllowedOriginsCached,
  getPublicCorsAllowedOriginsCached,
  resolveAllowedCorsOrigin as resolveAllowedCorsOriginBase,
  startupAdminCorsAllowedOrigins,
  startupHstsHeader,
  startupPublicCorsAllowedOrigins,
  type MutableHeaders,
} from '@/auth/cors'
import { createApiSecurityGuardPlugin } from '@/auth/api-security.plugin'
import { createRequestObservabilityPlugin } from '@/observability/request-observability.plugin'
import { createCoreApiRoutes } from '@/routes/core-routes'

export {
  __resetParsedOriginsCacheForTests,
  applyApiSecurityHeaders,
  buildHstsHeader,
  classifyCorsSurface,
  getParsedOrigins,
  isGraphQLEndpoint,
  isLocalHttpOrigin,
  matchesConfiguredCorsOrigin,
  normalizeConfiguredOrigin,
  normalizeOrigin,
  parseBooleanEnv,
  parseCorsAllowedOrigins,
  setCorsHeaders,
  toResponseHeaders,
} from '@/auth/cors'

/**
 * Boot-time CORS/HSTS snapshots are resolved (and validated) once inside
 * `@/auth/cors`, where a malformed value degrades to an empty allow-list instead
 * of throwing at module scope and preventing the worker from booting. Re-exported
 * here so existing importers keep the same surface.
 */
export {
  startupAdminCorsAllowedOrigins,
  startupPublicCorsAllowedOrigins,
  startupHstsHeader,
}

let lastLoggedCorsConfigError: string | null = null

export async function resolveAllowedCorsOrigin(request: Request, pathname: string): Promise<string | null> {
  // No Origin header: the base resolver returns null — skip building the
  // allow-lists entirely (the overwhelmingly common non-browser traffic).
  if (!request.headers.get('origin')) return null
  // Read the live request env instead of the import-time snapshot so CORS/BASE_URL
  // configuration changes apply without an isolate restart. A malformed live value
  // must not 500 every request: fall back to the validated startup snapshot.
  const liveEnv = ((env as Partial<Env> | undefined) ?? {}) as Partial<Env>
  let adminOrigins = startupAdminCorsAllowedOrigins
  let publicOrigins = startupPublicCorsAllowedOrigins
  try {
    adminOrigins = getAdminCorsAllowedOriginsCached(liveEnv)
    publicOrigins = getPublicCorsAllowedOriginsCached(liveEnv)
    lastLoggedCorsConfigError = null
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Log once per distinct error: a persistently malformed live config
    // must not become a per-request log flood.
    if (message !== lastLoggedCorsConfigError) {
      lastLoggedCorsConfigError = message
      logger.error('cors_live_configuration_invalid', {
        variables: 'ADMIN_CORS_ALLOWED_ORIGINS, CORS_ALLOWED_ORIGINS, PUBLIC_CORS_ALLOWED_ORIGINS, BASE_URL',
        error: message,
        fallback: 'startup allow-list snapshot',
      })
    }
  }
  return resolveAllowedCorsOriginBase(request, pathname, {
    adminOrigins,
    publicOrigins,
  })
}

/** Resolve HSTS from the live request env; fall back to the validated startup value. */
function resolveLiveHstsHeader(): string | null | undefined {
  try {
    return buildHstsHeader(((env as Partial<Env> | undefined) ?? {}) as Partial<Env>)
  } catch {
    return startupHstsHeader
  }
}

export function toHttpErrorStatus(status: unknown): number {
  if (typeof status !== 'number' || !Number.isInteger(status)) return 500
  if (status < 400 || status > 599) return 500
  return status
}

export function mapStatusToErrorCode(status: number): string {
  switch (status) {
    case 400:
      return 'BAD_REQUEST'
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'FORBIDDEN'
    case 404:
      return 'NOT_FOUND'
    case 405:
      return 'METHOD_NOT_ALLOWED'
    case 415:
      return 'UNSUPPORTED_MEDIA_TYPE'
    case 422:
      return 'VALIDATION_ERROR'
    case 429:
      return 'RATE_LIMITED'
    default:
      return status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST'
  }
}

export type CreateAppOptions = {
  pluginRegistry?: PluginRegistry
  pluginRuntime?: PluginRuntime
  metricSink?: MetricSink
  metricsRegistry?: MetricsRegistry
}

/** Cheap credential presence check before doing any session resolution work. */
function hasAuthCredentials(request: Request): boolean {
  return request.headers.has('authorization') || request.headers.has('cookie')
}

async function isAuthenticatedRequest(request: Request): Promise<boolean> {
  if (!hasAuthCredentials(request)) return false
  try {
    const actor = await resolveActorSessionDetails(request)
    return Boolean(actor.actorId)
  } catch {
    return false
  }
}

/**
 * Deep health (version, probe latencies, failure reasons) is only exposed to
 * authenticated callers, and only they trigger binding probes (cached ~5s so
 * polls are cheap). /api/health is rate-limit-exempt: anonymous callers must
 * never pay D1/KV/R2 probe cost — they get a status-only projection of the
 * cached probe result, or a zero-I/O binding-presence summary when no probe
 * result is cached yet.
 */
async function buildHealthResponseForRequest(request: Request) {
  if (await isAuthenticatedRequest(request)) {
    return getCachedHealthStatus()
  }
  const health = peekCachedHealthStatus() ?? buildAnonymousHealthSummary()
  const subsystems = Object.fromEntries(
    Object.entries(health.subsystems).map(([name, subsystem]) => [
      name,
      { status: subsystem.status },
    ])
  ) as HealthStatus['subsystems']
  return {
    status: health.status,
    timestamp: health.timestamp,
    subsystems,
  }
}

/** Generic, non-leaking messages for client errors surfaced through onError. */
const SANITIZED_4XX_MESSAGES: Record<number, string> = {
  400: 'Bad request',
  401: 'Authentication required',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  415: 'Unsupported media type',
  422: 'Request validation failed',
  429: 'Too many requests',
}

export const createApp = (options: CreateAppOptions = {}) => {
  const metricsRegistry =
    options.metricsRegistry ??
    (options.metricSink ? createMetricsRegistry(options.metricSink) : defaultMetricsRegistry)
  // Cross-isolate aggregation: when the optional ANALYTICS binding exists,
  // counters/durations are also exported to Workers Analytics Engine. The
  // Prometheus scrape above remains per-isolate. No-op when unbound.
  attachAnalyticsEngineSink(metricsRegistry)
  const pluginRt =
    options.pluginRuntime ??
    (options.pluginRegistry ? getPluginRuntimeForRegistry(options.pluginRegistry) : undefined)
  const scopedPluginsController = pluginRt ? createPluginsController(pluginRt) : pluginsController
  const scopedPluginRoutesController = pluginRt
    ? pluginRt.createLoadedPluginRoutesController()
    : createLoadedPluginRoutesController()

  const coreRoutes = createCoreApiRoutes({
    scopedPluginsController,
    scopedPluginRoutesController,
  })

  const securityPlugin = createApiSecurityGuardPlugin({
    hstsHeader: resolveLiveHstsHeader,
    resolveAllowedCorsOrigin,
  })

  const observabilityPlugin = createRequestObservabilityPlugin({
    metricsRegistry,
    hstsHeader: resolveLiveHstsHeader,
  })

  return applyTenantPathAliases(
    applyPublicAssetFormatAliases(
      new Elysia()
        .use(securityPlugin)
        .use(observabilityPlugin)
        .use(
          openapi({
            path: '/api/docs',
            documentation: {
              info: {
                title: 'EdgeCMS API',
                version: API_VERSION,
                description:
                  'Content Management System API powered by ElysiaJS on Cloudflare Workers',
              },
            },
          })
        )
        .use(betterAuthPlugin)
        // Better Auth parses its own request bodies.
        .all('/api/auth', { parse: 'none' }, ({ request }) => handleBetterAuth(request))
        .all('/api/auth/*', { parse: 'none' }, ({ request }) => handleBetterAuth(request))
        .get('/api/csrf', async ({ request, set }) => {
          const token = await createSignedCsrfToken((env as Env).BETTER_AUTH_SECRET!)
          ;(set.headers as MutableHeaders)['Set-Cookie'] = formatCsrfCookieHeader(token, {
            secure: getRequestUrl(request).protocol === 'https:',
          })
          return { success: true as const, data: { csrfToken: token } }
        })
        .get('/api/auth/access-token', { auth: true }, async ({ request, query, set }) => {
          const typedEnv = env as Env
          if (!typedEnv.JWT_HS256_SECRET) {
            set.status = 500
            return createErrorEnvelope('CONFIG_ERROR', 'Access tokens are not configured')
          }
          const rawTenant = (query as { tenant?: unknown } | undefined)?.tenant
          const tenantSlug = typeof rawTenant === 'string' && rawTenant ? rawTenant : undefined

          const actor = await resolveActorSessionDetails(request)
          if (!actor.actorId) {
            set.status = 401
            return createErrorEnvelope('UNAUTHORIZED', 'Authentication required')
          }

          let tid: string | undefined
          let tsl: string | undefined
          let trl: string | undefined
          let rv = 0
          let pv = 0
          // `grv` is user-scoped, so it is stamped even when no tenant is active:
          // access-token-guard.ts:76 revokes tenant-scoped tokens on a global-role
          // bump too. Omitting the claim is not neutral — isGlobalRevisionRevoked
          // treats an absent claim as revoked once any bump exists, so the only
          // minter in the app has to stamp it or the first bump turns every
          // refresh into a permanent TOKEN_STALE loop.
          const grv = (await getGlobalAuthRevision(typedEnv.CACHE, actor.actorId)) ?? 0
          if (tenantSlug) {
            const db = createDb(typedEnv.DB)
            const tenantResult = await tenantsService.findByIdOrSlug(db, tenantSlug)
            if (!tenantResult.success) {
              set.status = 404
              return createErrorEnvelope('NOT_FOUND', `Tenant '${tenantSlug}' not found`)
            }
            tid = tenantResult.data.id
            tsl = tenantResult.data.slug
            trl = await resolveTenantRoleForActor(typedEnv.DB, actor.actorId, tsl)
            if (!trl) {
              set.status = 403
              return createErrorEnvelope('FORBIDDEN', 'Tenant membership required')
            }
            const [authRevision, permissionRevision] = await Promise.all([
              getAuthRevision(typedEnv.CACHE, actor.actorId, tid),
              getPermissionRevision(typedEnv.CACHE, tid),
            ])
            rv = authRevision ?? 0
            pv = permissionRevision ?? 0
          }

          const issuedAt = Math.floor(Date.now() / 1000)
          const token = await createAccessToken(
            {
              sub: actor.actorId,
              role: actor.actorRole,
              tid,
              tsl,
              trl,
              rv,
              pv,
              grv,
              email: actor.actorEmail,
              // Stamp the verification verdict at mint, from the session-backed
              // truth. Downstream fast-path readers get this instead of re-guessing:
              // a token whose `ev` is absent grants no email-based super-admin.
              emailVerified: actor.actorEmailVerified,
              sa:
                hasSuperAdminRole(actor.actorSessionRoleRaw) ||
                hasSuperAdminRole(actor.actorUserRoleRaw),
            },
            typedEnv.JWT_HS256_SECRET,
            {
              issuer: typedEnv.JWT_ISSUER,
              audience: typedEnv.JWT_AUDIENCE,
              ttlSeconds: ACCESS_TOKEN_DEFAULT_TTL_SECONDS,
              issuedAtSeconds: issuedAt,
              betterAuthSecret: typedEnv.BETTER_AUTH_SECRET,
            }
          )
          return {
            success: true as const,
            data: {
              token,
              expiresAt: new Date(
                (issuedAt + ACCESS_TOKEN_DEFAULT_TTL_SECONDS) * 1000
              ).toISOString(),
            },
          }
        })

        // Global admin routes — tenant management (super-admin)
        .use(tenantsController)

        // Global routes (backward compatibility for single-tenant deployments)
        .use(coreRoutes)

        // Tenant-scoped routes — apply tenant middleware to resolve tenant context
        .group('/api/tenants/:tenantSlug', (app) =>
          app
            .use(tenantMiddleware)
            .use(rbacController)
            .use(coreRoutes)
        )

        .get('/api', ({ request }: { request: Request }) => buildHealthResponseForRequest(request))
        .get('/api/health', ({ request }: { request: Request }) => buildHealthResponseForRequest(request))
        .get('/api/health/live', () => ({ status: 'ok' as const }))
        .get('/api/bootstrap/status', async ({ request, set }: { request: Request; set: { status?: number | string } }) => {
          const typedEnv = env as Env
          // userCount is only exposed to authenticated callers; anonymous
          // callers still learn whether onboarding is required (boolean only).
          const authenticated = await isAuthenticatedRequest(request)
          try {
            const db = createDb(typedEnv.DB)
            if (authenticated) {
              const userCount = await usersRepository.countAll(db)
              return { needsOnboarding: userCount === 0, userCount }
            }
            // Same anonymous rule as /api/health: never pay a full-table
            // aggregate for a caller who is only told a boolean.
            return { needsOnboarding: !(await usersRepository.hasAnyUser(db)), userCount: undefined as number | undefined }
          } catch (err) {
            // A failed probe is NOT evidence of an empty instance. This used to
            // return 200 {needsOnboarding:true}, which made a D1 outage
            // indistinguishable from a fresh install: every visitor of a healthy
            // instance was routed to onboarding, and the admin could not tell
            // "confirmed empty" from "could not look" because the status said the
            // lookup succeeded. Report unavailability instead of guessing.
            logger.error('bootstrap_status_probe_failed', {
              error: err instanceof Error ? err.message : String(err),
              authenticated,
              note: 'onboarding state unknown; no needsOnboarding claim is made',
            })
            set.status = 503
            return { error: 'bootstrap_status_unavailable' }
          }
        })
        .post('/api/bootstrap/provision-tenant', { auth: true }, async ({ user, set }) => {
          const db = createDb((env as Env).DB)
          const result = await ensureUserHasOnboardingTenant(db, {
            id: user.id,
            name: user.name,
            email: user.email,
          })
          return toServiceResponse(set, result, { successStatus: 201 })
        })
        .get('/api/me', { auth: true }, ({ user }) => {
          const typedEnv = env as Env
          const rawRole = (user as { role?: unknown }).role
          const role =
            hasSuperAdminRole(rawRole) ||
            isSuperAdminEmail(
              {
                email: user.email,
                emailVerified: (user as { emailVerified?: unknown }).emailVerified,
              },
              parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
            )
              ? 'superadmin'
              : typeof rawRole === 'string'
                ? rawRole
                : 'viewer'

          return {
            id: user.id,
            name: user.name,
            email: user.email,
            role,
          }
        })
        .get('/api/me/tenants', { auth: true }, async ({ user, set }) => {
          set.headers['Cache-Control'] = 'no-store'
          set.headers['CDN-Cache-Control'] = 'no-store'
          const data = await tenantsRepository.listActiveMemberships(createDb((env as Env).DB), user.id)
          return { success: true as const, data }
        })
        // Prometheus scrape endpoint — admin-only, reads the in-memory registry
        // (replaces the removed per-increment KV metric sink). Authorization uses
        // the shared CASL gate (same as api-security.plugin) so DB custom grants
        // are honored instead of a divergent inline role check.
        .get('/api/admin/metrics', { auth: true }, async ({ user, set, request }) => {
          const typedEnv = env as Env
          const rawRole = (user as { role?: unknown }).role
          let actorSessionRoleRaw: string | undefined
          let actorUserRoleRaw: string | undefined
          let sessionActorRole: AuthorizationPrincipal['actorRole']
          try {
            const actor = await resolveActorSessionDetails(request)
            actorSessionRoleRaw = actor.actorSessionRoleRaw
            actorUserRoleRaw = actor.actorUserRoleRaw
            sessionActorRole = actor.actorRole
          } catch {
            // Session backend unavailable: fall back to the macro-resolved role.
          }
          const principal: AuthorizationPrincipal = {
            actorId: user.id,
            actorRole:
              sessionActorRole ??
              (rawRole === 'admin' || rawRole === 'editor' || rawRole === 'viewer'
                ? rawRole
                : undefined),
            isSuperAdmin:
              hasSuperAdminRole(rawRole) ||
              hasSuperAdminRole(actorSessionRoleRaw) ||
              hasSuperAdminRole(actorUserRoleRaw),
            isSuperAdminByEmail: isSuperAdminEmail(
              {
                email: user.email,
                emailVerified: (user as { emailVerified?: unknown }).emailVerified,
              },
              parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
            ),
          }
          let decision = authorizeApiRequest({
            pathname: '/api/admin/metrics',
            method: 'GET',
            principal,
          })
          if (
            !decision.allowed &&
            decision.code === 'FORBIDDEN' &&
            request.headers.has('authorization')
          ) {
            // DB permissions are additive grants over role abilities (mirrors
            // api-security.plugin): a role-only deny may still be allowed by a
            // custom grant carried on the request's access token.
            const jwtValidation = await validateRequestJwt(request, {
              secret: typedEnv.JWT_HS256_SECRET,
              issuer: typedEnv.JWT_ISSUER,
              audience: typedEnv.JWT_AUDIENCE,
              required: false,
            })
            const claims =
              jwtValidation.valid && jwtValidation.payload
                ? parseAccessClaims(jwtValidation.payload)
                : undefined
            // Principal mixing guard: the bearer may only contribute its
            // tenant role when it was minted for this session principal.
            if (claims?.tid && claims.trl && claims.sub === principal.actorId) {
              const permissionsResult = await rbacService.getEffectivePermissions(
                createDb(typedEnv.DB),
                claims.tid,
                claims.trl
              )
              if (permissionsResult.success) {
                decision = authorizeApiRequest({
                  pathname: '/api/admin/metrics',
                  method: 'GET',
                  principal: { ...principal, tenantRole: claims.trl as TenantActorRole },
                  customPermissions: permissionsResult.data,
                })
              }
            }
          }
          if (!decision.allowed) {
            set.status = decision.status
            return createErrorEnvelope(decision.code, decision.message)
          }
          set.headers['Content-Type'] = 'text/plain; version=0.0.4; charset=utf-8'
          set.headers['Cache-Control'] = 'no-store'
          return renderPrometheusText(metricsRegistry)
        })
        .onError(({ code, error, set, request }) => {
          // Prefer the ID already minted by the observability plugin and written
          // to the response headers, so logs match what the client sees.
          const responseHeaders = set.headers as Record<string, unknown> | undefined
          const headerRequestId = responseHeaders?.['x-request-id']
          const requestId =
            (typeof headerRequestId === 'string' && headerRequestId
              ? headerRequestId
              : request
                ? getOrCreateRequestId(request)
                : 'unknown')
          logger.error('request_failed', {
            code,
            status: set.status,
            requestId,
            error:
              error instanceof Error
                ? { name: error.name, message: error.message, stack: error.stack }
                : { message: String(error) },
          })
          if (code === 'VALIDATION') {
            set.status = 422
            return createErrorEnvelope('VALIDATION_ERROR', 'Request validation failed')
          }
          if (code === 'NOT_FOUND') {
            set.status = 404
            return createErrorEnvelope('NOT_FOUND', 'Route not found')
          }
          if (code === 'METHOD_NOT_ALLOWED') {
            set.status = 405
            return createErrorEnvelope('METHOD_NOT_ALLOWED', 'Method not allowed')
          }

          const status = toHttpErrorStatus(set.status)
          set.status = status
          // Never echo raw error.message to clients: 5xx stays suppressed and
          // 4xx uses a fixed generic message per status code.
          const message =
            status >= 500
              ? 'Internal server error'
              : SANITIZED_4XX_MESSAGES[status] ?? 'Request failed'

          return createErrorEnvelope(mapStatusToErrorCode(status), message)
        })
    )
  )
}

const startupEnv = (env ?? {}) as Partial<Env>
const configuredPluginHookTimeoutMs = parsePluginHookTimeoutMs(startupEnv.EDGE_PLUGIN_HOOK_TIMEOUT_MS)
if (configuredPluginHookTimeoutMs !== undefined) {
  pluginRegistry.setHookTimeoutMs(configuredPluginHookTimeoutMs)
}
if (startupEnv.EDGE_PLUGINS_JSON) {
  await reloadConfiguredPlugins(startupEnv.EDGE_PLUGINS_JSON, pluginRegistry, {
    kv: startupEnv.CACHE,
  })
}

let hasWarmedCache = false

export function resetPublicCacheWarmingState(): void {
  hasWarmedCache = false
}

export function warmPublicCacheInBackground(workerEnv?: Env, executionCtx?: ExecutionContext): void {
  if (hasWarmedCache) return

  const targetEnv = (workerEnv ?? env) as Env
  // Default OFF: every isolate birth paid up to 150 collections of D1 reads
  // + KV puts (duplicated per isolate, regenerated after each version bump)
  // to save first-hit latency that CDN + singleflight already absorb.
  // Opt back in per-env with EDGE_CACHE_WARMING=1.
  if (targetEnv.EDGE_CACHE_WARMING !== '1') return
  const hasWarmableBindings =
    !!targetEnv.CACHE &&
    typeof targetEnv.CACHE.get === 'function' &&
    typeof targetEnv.CACHE.put === 'function' &&
    !!targetEnv.DB &&
    typeof targetEnv.DB.prepare === 'function'

  if (!hasWarmableBindings) {
    if (targetEnv.CACHE && targetEnv.DB) {
      logger.warn('public_cache_warming_skipped_missing_bindings', {
        hasDbPrepare: typeof (targetEnv.DB as unknown as { prepare?: unknown }).prepare === 'function',
        hasKvGet: typeof (targetEnv.CACHE as unknown as { get?: unknown }).get === 'function',
        hasKvPut: typeof (targetEnv.CACHE as unknown as { put?: unknown }).put === 'function',
      })
    }
    return
  }

  // Mark warmed only once usable bindings are confirmed, so a first request
  // without bindings does not permanently disable warming for the isolate.
  hasWarmedCache = true

  const promise = (async () => {
    const db = createDb(targetEnv.DB)
    // Warm per tenant: an unscoped findAll would mix tenants' collections and
    // let the first tenant win on slug collisions (cross-tenant cache poisoning).
    const tenants = await tenantsRepository.findAll(db, { limit: 100 })
    // One budget for the whole invocation. The caps above are per-tenant (100 tenants)
    // and per-collection-list (100 rows), so alone they multiply out to ~10k subrequests
    // against Cloudflare's 1,000/request ceiling — warming could never finish. Tenants are
    // still warmed one iteration each, so the per-tenant scoping intent is untouched.
    const budget = createWarmCacheBudget(PUBLIC_WARM_COLLECTION_BUDGET)
    let warmedTotal = 0
    let shedCollections = 0
    let shedTenants = 0

    for (const [index, tenant] of tenants.entries()) {
      if (budget.remaining <= 0) {
        shedTenants = tenants.length - index
        break
      }
      const result = await warmPublicCache({
        db,
        kv: targetEnv.CACHE,
        getCollections: async (scopedDb) => {
          const { rows, truncated } = await collectionsRepository.findAllWithTruncation(
            scopedDb,
            tenant.id
          )
          if (truncated) {
            incrementMetric('collections_findall_truncated_total', { surface: 'warming' })
            logger.warn('collections_warming_truncated', { tenantId: tenant.id })
          }
          return rows.map((c) => ({
            id: c.id,
            slug: c.slug,
            singleton: c.singleton,
            defaultLocale: c.defaultLocale ?? 'en',
          }))
        },
        getCollectionList: (p) => publicService.getCollectionList({ ...p, tenantId: tenant.id }),
        getSingletonEntry: (p) => publicService.getSingletonEntry({ ...p, tenantId: tenant.id }),
        budget,
      })
      warmedTotal += result.warmed
      shedCollections += result.shed
    }

    if (shedTenants > 0 || shedCollections > 0) {
      incrementMetric('public_cache_warming_budget_exhausted_total', { surface: 'request' })
      logger.warn('public_cache_warming_budget_exhausted', {
        tenants: tenants.length,
        shedTenants,
        shedCollections,
        warmed: warmedTotal,
        budget: PUBLIC_WARM_COLLECTION_BUDGET,
      })
    }
  })().catch((err) => {
    logger.warn('public_cache_warming_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  })

  if (executionCtx && typeof executionCtx.waitUntil === 'function') {
    executionCtx.waitUntil(promise)
  }
}

export type App = ReturnType<typeof createApp>

// Re-export runtime bootstrap and lifecycle helpers for standalone consumers
export {
  bootstrapApp,
  parsePluginHookTimeoutMs,
  ensureWorkerBootstrapped,
  resetWorkerBootstrapStateForTests,
  type BootstrapOptions,
  type BootstrapResult,
} from '@/runtime/bootstrap'
export {
  createPluginRuntime,
  type PluginRuntime,
} from '@/plugins/plugin-loader'
export {
  createPluginRegistry,
  type PluginRegistry,
} from '@/plugins/plugin-registry'
export {
  createMetricsRegistry,
  type MetricSink,
  type MetricsRegistry,
} from '@/observability/metrics'
export type { Env } from '@/env'
