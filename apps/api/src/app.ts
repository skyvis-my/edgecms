import { env } from 'cloudflare:workers'
import { openapi } from '@elysia/openapi'
import { Elysia } from 'elysia'
import { aiController } from '@/ai/ai.controller'
import { warmPublicCache } from '@/cache/cache-warming'
import { assetsController } from '@/assets/assets.controller'
import { cacheStatsController } from '@/cache/cache-stats.controller'
import { systemController } from '@/system/system.controller'
import { betterAuthPlugin, handleBetterAuth } from '@/auth/auth.middleware'
import { authorizeApiRequest, requiresAuthorizationCheck } from '@/auth/authorization'
import {
  createSignedCsrfToken,
  formatCsrfCookieHeader,
  requiresCsrf,
  validateCsrfToken,
} from '@/auth/csrf.middleware'
import { validateRequestJwt } from '@/auth/jwt'
import {
  consumeRateLimitDistributed,
  getRateLimitKey,
  getRateLimitPolicy,
} from '@/auth/rate-limit.middleware'
import { resolveActorSessionDetails, resolveTenantRoleForActor } from '@/auth/rbac'
import type { ActorRole, TenantActorRole } from '@/auth/rbac'
import { rbacService } from '@/auth/rbac.service'
import { rbacController } from '@/auth/rbac.controller'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { ensureUserHasOnboardingTenant } from '@/bootstrap/onboarding-tenant'
import { collectionsController } from '@/collections/collections.controller'
import { collectionsRepository } from '@/collections/collections.repository'
import { commandsController } from '@/commands/commands.controller'
import { createDb } from '@/database/db'
import { entriesController } from '@/entries/entries.controller'
import type { Env } from '@/env'
import { buildHealthStatus } from '@/health'
import {
  createMetricsRegistry,
  createRequestMetrics,
  defaultMetricsRegistry,
  type MetricSink,
  type MetricsRegistry,
} from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { getOrCreateRequestId, setRequestIdHeader, createTraceparentHeader } from '@/observability/tracing'
import { getRequestUrl, getRequestPathname } from '@/shared/utils/request-url'
import {
  createLoadedPluginRoutesController,
  getPluginRuntimeForRegistry,
  type PluginRuntime,
  reloadConfiguredPlugins,
} from '@/plugins/plugin-loader'
import { type PluginRegistry, pluginRegistry } from '@/plugins/plugin-registry'
import { parsePluginHookTimeoutMs } from '@/runtime/bootstrap'
import { createPluginsController, pluginsController } from '@/plugins/plugins.controller'
import { mcpController } from '@/mcp/mcp.controller'
import { graphqlController } from '@/graphql/graphql.controller'
import { publicController } from '@/public/public.controller'
import { publicService } from '@/public/public.service'
import { applyPublicAssetFormatAliases } from '@/public/public-assets-path-normalizer'
import { relationsController } from '@/relations/relations.controller'
import { syncController } from '@/sync/sync.controller'
import { tenantMiddleware } from '@/tenants/tenant.middleware'
import { extractTenantSlug } from '@/tenants/tenant-path'
import { applyTenantPathAliases } from '@/tenants/tenant-path-normalizer'
import { tenantsController } from '@/tenants/tenants.controller'
import { tenantsService } from '@/tenants/tenants.service'
import { usersRepository } from '@/users/users.repository'
import { usersController } from '@/users/users.controller'
import { API_VERSION } from '@/version'
import { versioningController } from '@/versioning/versioning.controller'
import { webhooksController } from '@/webhooks/webhooks.controller'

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
import {
  applyApiSecurityHeaders,
  buildHstsHeader,
  CORS_PREFLIGHT_CACHE_CONTROL,
  normalizeConfiguredOrigin,
  parseBooleanEnv,
  parseCorsAllowedOrigins,
  resolveAllowedCorsOrigin as resolveAllowedCorsOriginBase,
  setCorsHeaders,
  toResponseHeaders,
  type MutableHeaders,
} from '@/auth/cors'

const typedStartupEnv = (env as Partial<Env> | undefined) ?? {}

const startupBaseUrlOrigin = typedStartupEnv.BASE_URL
  ? normalizeConfiguredOrigin(typedStartupEnv.BASE_URL)
  : undefined
export const startupAdminCorsAllowedOrigins = parseCorsAllowedOrigins(
  typedStartupEnv.ADMIN_CORS_ALLOWED_ORIGINS ?? typedStartupEnv.CORS_ALLOWED_ORIGINS,
  ['http://localhost:5173', ...(startupBaseUrlOrigin ? [startupBaseUrlOrigin] : [])]
)
export const startupPublicCorsAllowedOrigins = parseCorsAllowedOrigins(
  typedStartupEnv.PUBLIC_CORS_ALLOWED_ORIGINS,
  []
)
export const startupHstsHeader = buildHstsHeader(typedStartupEnv)

export async function resolveAllowedCorsOrigin(request: Request, pathname: string): Promise<string | null> {
  return resolveAllowedCorsOriginBase(request, pathname, {
    adminOrigins: startupAdminCorsAllowedOrigins,
    publicOrigins: startupPublicCorsAllowedOrigins,
  })
}

function createErrorEnvelope(code: string, message: string, details?: unknown) {
  return {
    success: false as const,
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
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

export type CreateAppOptions = {
  pluginRegistry?: PluginRegistry
  pluginRuntime?: PluginRuntime
  metricSink?: MetricSink
  metricsRegistry?: MetricsRegistry
}

export const createApp = (options: CreateAppOptions = {}) => {
  const metricsRegistry =
    options.metricsRegistry ??
    (options.metricSink ? createMetricsRegistry(options.metricSink) : defaultMetricsRegistry)
  const pluginRt =
    options.pluginRuntime ??
    (options.pluginRegistry ? getPluginRuntimeForRegistry(options.pluginRegistry) : undefined)
  const scopedPluginsController = pluginRt ? createPluginsController(pluginRt) : pluginsController
  const scopedPluginRoutesController = pluginRt
    ? pluginRt.createLoadedPluginRoutesController()
    : createLoadedPluginRoutesController()

  return applyTenantPathAliases(
    applyPublicAssetFormatAliases(
      new Elysia()
      .onRequest(({ request, set }) => {
        const url = getRequestUrl(request)
        const pathname = url.pathname
        const headers = set.headers as MutableHeaders
        applyApiSecurityHeaders(headers, pathname)
        if (startupHstsHeader && url.protocol === 'https:') {
          headers['Strict-Transport-Security'] = startupHstsHeader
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
      }).derive('global', ({ request }) => {
        const url = getRequestUrl(request)
        return { 
            requestId: getOrCreateRequestId(request),
            requestMetrics: createRequestMetrics(),
            metrics: metricsRegistry,
            parsedUrl: url,
            pathname: url.pathname,
          }
      }).onAfterHandle('global', (ctx) => {
        const pathname = (ctx as { pathname?: string }).pathname ?? getRequestPathname(ctx.request)
        const requestId = ctx.requestId ?? getOrCreateRequestId(ctx.request)
        
        // Flush per-request metrics in batch
        ctx.requestMetrics?.flush((name: string, labels: Record<string, string>, _value: number) => {
          metricsRegistry.increment(name, labels)
        })
        
        metricsRegistry.increment('http_requests_total', {
          method: ctx.request.method,
          path: pathname,
          status: String(ctx.set.status ?? 200),
        })
        setRequestIdHeader(ctx.set, requestId)
      
        // Set W3C traceparent header for distributed tracing
        const traceparent = createTraceparentHeader(requestId)
        const headers = ctx.set.headers as MutableHeaders
        headers['traceparent'] = traceparent
      
        logger.info('request_completed', {
          method: ctx.request.method,
          path: pathname,
          status: String(ctx.set.status ?? 200),
          requestId,
        })
      
        // API version header
        headers['X-API-Version'] = API_VERSION
      
        // Security headers
        applyApiSecurityHeaders(headers, pathname)
        const url = (ctx as { parsedUrl?: URL }).parsedUrl ?? getRequestUrl(ctx.request)
        if (startupHstsHeader && url.protocol === 'https:') {
          headers['Strict-Transport-Security'] = startupHstsHeader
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
      .onBeforeHandle(async (ctx) => {
        const pathname = (ctx as { pathname?: string }).pathname ?? getRequestPathname(ctx.request)
        const allowedOrigin = await resolveAllowedCorsOrigin(ctx.request, pathname)
        if (allowedOrigin) {
          setCorsHeaders(ctx.set.headers as MutableHeaders, allowedOrigin)
        }

        const method = ctx.request.method
        const tenantSlug = extractTenantSlug(pathname)
        const typedEnv = env as Env
        const shouldCheckAuthorization = requiresAuthorizationCheck(pathname, method)

        if (shouldCheckAuthorization) {
          const jwtValidation = await validateRequestJwt(ctx.request, {
            secret: typedEnv.JWT_HS256_SECRET,
            issuer: typedEnv.JWT_ISSUER,
            audience: typedEnv.JWT_AUDIENCE,
            required: parseBooleanEnv(typedEnv.JWT_REQUIRED_FOR_ADMIN),
          })
          if (!jwtValidation.valid) {
            ctx.set.status = 401
            return {
              success: false as const,
              error: { code: jwtValidation.code, message: jwtValidation.message },
            }
          }
        }

        let actorId: string | undefined
        let actorRole: ActorRole | undefined
        let actorSessionRoleRaw: string | undefined
        let actorUserRoleRaw: string | undefined
        let actorEmail: string | undefined
        if (shouldResolveActorSession(pathname, method)) {
          try {
            const actor = await resolveActorSessionDetails(ctx.request)
            actorId = actor.actorId
            actorRole = actor.actorRole
            actorSessionRoleRaw = actor.actorSessionRoleRaw
            actorUserRoleRaw = actor.actorUserRoleRaw
            actorEmail = actor.actorEmail
          } catch (err) {
            logger.warn('actor_session_resolution_failed', { error: err instanceof Error ? err.message : String(err) })
          }
        }

        if (shouldRateLimitRequest(pathname)) {
          const clientIp = ctx.request.headers.get('cf-connecting-ip') ?? undefined
          const rateLimitPolicy = getRateLimitPolicy(pathname, method)
          const rate = await consumeRateLimitDistributed(
            getRateLimitKey(pathname, method, actorId, tenantSlug, clientIp),
            {
              kv: typedEnv.CACHE,
              windowMs: rateLimitPolicy.windowMs,
              limit: rateLimitPolicy.limit,
            }
          )
          if (!rate.allowed) {
            ctx.set.status = 429
            return {
              success: false as const,
              error: { code: 'RATE_LIMITED', message: 'Too many requests' },
            }
          }
        }

        if (
          requiresCsrf(pathname, method) &&
          !(await validateCsrfToken(ctx.request, typedEnv.BETTER_AUTH_SECRET!))
        ) {
          ctx.set.status = 403
          return {
            success: false as const,
            error: { code: 'CSRF_REQUIRED', message: 'Invalid or missing CSRF token' },
          }
        }

        if (shouldCheckAuthorization) {
          const superAdminEmails = parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
          let tenantId: string | undefined
          let tenantRole: TenantActorRole | undefined
          if (actorId && tenantSlug) {
            const db = createDb(typedEnv.DB)
            const tenantResult = await tenantsService.findByIdOrSlug(db, tenantSlug)
            tenantId = tenantResult.success ? tenantResult.data.id : undefined
            tenantRole = await resolveTenantRoleForActor(typedEnv.DB, actorId, tenantSlug)
          }

          // Fetch custom permissions from database if tenant role exists
          let customPermissions: import('@/auth/authorization').DbPermission[] | undefined
          if (tenantId && tenantRole) {
            const db = createDb(typedEnv.DB)
            const permissionsResult = await rbacService.getEffectivePermissions(db, tenantId, tenantRole)
            if (permissionsResult.success) {
              customPermissions = permissionsResult.data
            }
          }

          const authorization = authorizeApiRequest({
            pathname,
            method,
            principal: {
              actorId,
              actorRole,
              tenantRole,
              isSuperAdmin:
                hasSuperAdminRole(actorSessionRoleRaw) || hasSuperAdminRole(actorUserRoleRaw),
              isSuperAdminByEmail: isSuperAdminEmail(actorEmail, superAdminEmails),
            },
            customPermissions,
          })
          if (!authorization.allowed) {
            ctx.set.status = authorization.status
            return {
              success: false as const,
              error: { code: authorization.code, message: authorization.message },
            }
          }
        }

      })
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
      .all('/api/auth', ({ request }) => handleBetterAuth(request))
      .all('/api/auth/*', ({ request }) => handleBetterAuth(request))
      .get('/api/csrf', async ({ request, set }) => {
        const token = await createSignedCsrfToken((env as Env).BETTER_AUTH_SECRET!)
        ;(set.headers as MutableHeaders)['Set-Cookie'] = formatCsrfCookieHeader(token, {
          secure: getRequestUrl(request).protocol === 'https:',
        })
        return { success: true as const, data: { csrfToken: token } }
      })

      // Global admin routes — tenant management (super-admin)
      .use(tenantsController)

      // Global routes (backward compatibility for single-tenant deployments)
      .use(publicController)
      .use(graphqlController)
      .use(assetsController)
      .use(aiController)
      .use(collectionsController)
      .use(commandsController)
      .use(entriesController)
      .use(scopedPluginsController)
      .use(scopedPluginRoutesController)
      .use(relationsController)
      .use(syncController)
      .use(usersController)
      .use(versioningController)
      .use(cacheStatsController)
      .use(systemController)
      .use(webhooksController)
      .use(mcpController)

      // Tenant-scoped routes — apply tenant middleware to resolve tenant context
      .group('/api/tenants/:tenantSlug', (app) =>
        app
          .use(tenantMiddleware)
          // Tenant-scoped admin routes
          .use(aiController)
          .use(mcpController)
          .use(collectionsController)
          .use(commandsController)
          .use(entriesController)
          .use(scopedPluginsController)
          .use(scopedPluginRoutesController)
          .use(relationsController)
          .use(syncController)
          .use(usersController)
          .use(versioningController)
          .use(cacheStatsController)
          .use(systemController)
          .use(webhooksController)
          .use(rbacController)
          .use(assetsController)
          // Tenant-scoped public routes
          .use(publicController)
          .use(graphqlController)
      )

      .get('/api', async () => buildHealthStatus())
      .get('/api/health', async () => buildHealthStatus())
      .get('/api/health/live', () => ({ status: 'ok' as const }))
      .get('/api/bootstrap/status', async () => {
        const typedEnv = env as Env
        try {
          const db = createDb(typedEnv.DB)
          const userCount = await usersRepository.countAll(db)

          return {
            needsOnboarding: userCount === 0,
            userCount,
          }
        } catch {
          return {
            needsOnboarding: true,
            userCount: 0,
          }
        }
      })
      .post('/api/bootstrap/provision-tenant', { auth: true }, async ({ user, set }) => {
        const db = createDb((env as Env).DB)
        const result = await ensureUserHasOnboardingTenant(db, {
          id: user.id,
          name: user.name,
          email: user.email,
        })
        if (!result.success) {
          set.status = result.error.code === 'CONFLICT' ? 409 : 400
          return { success: false as const, error: result.error }
        }
        set.status = 201
        return { success: true as const, data: result.data }
      })
      .get('/api/me', { auth: true }, ({ user }) => {
        const typedEnv = env as Env
        const rawRole = (user as { role?: unknown }).role
        const role =
          hasSuperAdminRole(rawRole) ||
          isSuperAdminEmail(user.email, parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS))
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
      .onError(({ code, error, set }) => {
        logger.error('request_failed', {
          code,
          status: set.status,
          error: error instanceof Error ? error.stack ?? error.message : String(error),
        })
        if (code === 'VALIDATION') {
          set.status = 422
          return createErrorEnvelope('VALIDATION_ERROR', 'Request validation failed')
        }
        if (code === 'NOT_FOUND') {
          set.status = 404
          return createErrorEnvelope('NOT_FOUND', 'Route not found')
        }

        const status = toHttpErrorStatus(set.status)
        set.status = status
        const message =
          status >= 500
            ? 'Internal server error'
            : error instanceof Error
              ? error.message
              : 'Request failed'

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
  hasWarmedCache = true

  const targetEnv = (workerEnv ?? env) as Env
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

  const promise = warmPublicCache({
    db: createDb(targetEnv.DB),
    kv: targetEnv.CACHE,
    getCollections: async (db) => {
      const rows = await collectionsRepository.findAll(db)
      return rows.map((c) => ({
        id: c.id,
        slug: c.slug,
        singleton: c.singleton,
        defaultLocale: c.defaultLocale ?? 'en',
      }))
    },
    getCollectionList: (p) => publicService.getCollectionList(p),
    getSingletonEntry: (p) => publicService.getSingletonEntry(p),
  }).catch((err) => {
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
