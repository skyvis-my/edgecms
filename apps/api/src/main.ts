import { env } from 'cloudflare:workers'
import { openapi } from '@elysiajs/openapi'
import { Elysia } from 'elysia'
import { CloudflareAdapter } from 'elysia/adapter/cloudflare-worker'
import { aiController } from '@/ai/ai.controller'
import { assetsController } from '@/assets/assets.controller'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { requiresCsrf, validateCsrfToken } from '@/auth/csrf.middleware'
import { consumeRateLimit, getRateLimitKey } from '@/auth/rate-limit.middleware'
import { ensureUserHasOnboardingTenant } from '@/bootstrap/onboarding-tenant'
import { canMutate, isAdminMutationPath, resolveActorFromSession } from '@/auth/rbac'
import { collectionsController } from '@/collections/collections.controller'
import { commandsController } from '@/commands/commands.controller'
import { createDb } from '@/database/db'
import { entriesController } from '@/entries/entries.controller'
import { buildHealthStatus } from '@/health'
import { incrementMetric } from '@/observability/metrics'
import { getOrCreateRequestId, setRequestIdHeader } from '@/observability/tracing'
import { publicController } from '@/public/public.controller'
import { relationsController } from '@/relations/relations.controller'
import { syncController } from '@/sync/sync.controller'
import { tenantMiddleware } from '@/tenants/tenant.middleware'
import { applyTenantPathAliases } from '@/tenants/tenant-path-normalizer'
import { tenantsController } from '@/tenants/tenants.controller'
import { usersController } from '@/users/users.controller'
import { versioningController } from '@/versioning/versioning.controller'
import { webhooksController } from '@/webhooks/webhooks.controller'

/**
 * Cloudflare Worker environment bindings.
 * These correspond to the bindings defined in wrangler.toml:
 *   - DB: D1 database for content storage
 *   - CACHE: KV namespace for caching
 *   - MEDIA: R2 bucket for media/file storage
 *   - ASSETS: Cloudflare Workers Static Assets (admin SPA)
 *   - PUBLISH_SCHEDULER: Durable Object for publish/unpublish scheduling
 *   - WEBHOOK_QUEUE: Cloudflare Queue for webhook delivery
 */
export interface Env {
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
  ASSETS: Fetcher
  PUBLISH_SCHEDULER: DurableObjectNamespace
  WEBHOOK_QUEUE: Queue
  BETTER_AUTH_SECRET?: string
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
  AI_GATEWAY_URL?: string
  CF_API_TOKEN?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  SUPER_ADMIN_EMAILS?: string
}

const CORS_ALLOWED_ORIGINS = new Set(['http://localhost:5173'])
const CORS_ALLOWED_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS'
const CORS_ALLOWED_HEADERS = 'Content-Type,Authorization,X-CSRF-Token'

/**
 * CMS Worker application.
 *
 * Routing strategy:
 *   - /api/auth/* — Global authentication (better-auth)
 *   - /api/admin/* — Global admin routes (backward compatibility for single-tenant)
 *   - /api/tenants/:tenantSlug/admin/* — Tenant-scoped admin routes (collections, entries, commands, sync)
 *   - /api/tenants/:tenantSlug/public/* — Tenant-scoped public read API
 *   - /api/public/* — Global public routes (backward compatibility for single-tenant)
 *   - All other routes are served by Cloudflare Workers Static Assets
 *     (configured in wrangler.toml [assets] section) which serves
 *     the admin SPA with SPA fallback for client-side routing.
 *
 * Multi-tenant architecture:
 *   - Global routes (/api/admin/*, /api/auth/*, /api/public/*) continue to work for single-tenant deployments
 *   - Tenant-scoped routes (/api/tenants/:tenantSlug/*) use the tenant middleware to resolve tenant context
 *   - Tenant middleware extracts slug, validates tenant, and attaches tenant context to request
 */
const app = applyTenantPathAliases(
  new Elysia({ adapter: CloudflareAdapter, aot: false })
    .derive(({ request }) => ({
      requestId: getOrCreateRequestId(request),
    }))
    .onBeforeHandle(async (ctx) => {
      const origin = ctx.request.headers.get('origin')
      const isAllowedOrigin = origin ? CORS_ALLOWED_ORIGINS.has(origin.replace(/\/$/, '')) : false
      if (isAllowedOrigin) {
        ctx.set.headers['Access-Control-Allow-Origin'] = origin as string
        ctx.set.headers['Access-Control-Allow-Credentials'] = 'true'
        ctx.set.headers['Access-Control-Allow-Methods'] = CORS_ALLOWED_METHODS
        ctx.set.headers['Access-Control-Allow-Headers'] = CORS_ALLOWED_HEADERS
        ctx.set.headers.Vary = 'Origin'
      }

      if (ctx.request.method === 'OPTIONS') {
        ctx.set.status = 204
        return new Response(null, { status: 204, headers: ctx.set.headers })
      }

      const pathname = new URL(ctx.request.url).pathname
      const method = ctx.request.method
      const { actorId, actorRole } = await resolveActorFromSession(ctx.request)
      const tenantSlug = pathname.startsWith('/api/tenants/') ? pathname.split('/')[3] : undefined

      if (requiresCsrf(pathname, method) && !validateCsrfToken(ctx.request)) {
        ctx.set.status = 403
        return {
          success: false as const,
          error: { code: 'CSRF_REQUIRED', message: 'Invalid or missing CSRF token' },
        }
      }

      if (isAdminMutationPath(pathname, method) && !actorId) {
        ctx.set.status = 401
        return {
          success: false as const,
          error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
        }
      }

      if (isAdminMutationPath(pathname, method) && !canMutate(actorRole)) {
        ctx.set.status = 403
        return { success: false as const, error: { code: 'FORBIDDEN', message: 'Insufficient role' } }
      }

      const rate = consumeRateLimit(getRateLimitKey(pathname, actorId, tenantSlug))
      if (!rate.allowed) {
        ctx.set.status = 429
        return {
          success: false as const,
          error: { code: 'RATE_LIMITED', message: 'Too many requests' },
        }
      }
    })
    .use(
      openapi({
        path: '/api/docs',
        documentation: {
          info: {
            title: 'EdgeCMS API',
            version: '0.1.0',
            description: 'Content Management System API powered by ElysiaJS on Cloudflare Workers',
          },
        },
      })
    )
    .use(betterAuthPlugin)

    // Global admin routes — tenant management (super-admin)
    .use(tenantsController)

    // Global routes (backward compatibility for single-tenant deployments)
    .use(publicController)
    .use(assetsController)
    .use(aiController)
    .use(collectionsController)
    .use(commandsController)
    .use(entriesController)
    .use(relationsController)
    .use(syncController)
    .use(usersController)
    .use(versioningController)
    .use(webhooksController)

    // Tenant-scoped routes — apply tenant middleware to resolve tenant context
    .group('/api/tenants/:tenantSlug', (app) =>
      app
        .use(tenantMiddleware)
        // Tenant-scoped admin routes
        .use(aiController)
        .use(collectionsController)
        .use(commandsController)
        .use(entriesController)
        .use(relationsController)
        .use(syncController)
        .use(usersController)
        .use(versioningController)
        .use(webhooksController)
        .use(assetsController)
        // Tenant-scoped public routes
        .use(publicController)
    )

    .get('/api', () => buildHealthStatus())
    .get('/api/health', () => buildHealthStatus())
    .get('/api/bootstrap/status', async () => {
      const typedEnv = env as Env
      try {
        const result = await typedEnv.DB.prepare('SELECT COUNT(*) as count FROM user').first<{
          count: number | string | null
        }>()
        const parsedCount =
          typeof result?.count === 'number'
            ? result.count
            : typeof result?.count === 'string'
              ? Number(result.count)
              : 0
        const userCount = Number.isFinite(parsedCount) ? parsedCount : 0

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
    .post(
      '/api/bootstrap/provision-tenant',
      async ({ user, set }) => {
        const db = createDb((env as unknown as Env).DB)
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
      },
      { auth: true }
    )
    .get(
      '/api/me',
      ({ user }) => ({
        id: user.id,
        name: user.name,
        email: user.email,
      }),
      { auth: true }
    )
    .onAfterHandle((ctx) => {
      const pathname = new URL(ctx.request.url).pathname
      incrementMetric('http_requests_total', {
        method: ctx.request.method,
        path: pathname,
        status: String(ctx.set.status ?? 200),
      })
      setRequestIdHeader(ctx.set, ctx.requestId)
    })
)

export default app

// Export Durable Object classes
export { PublishScheduler } from '@/scheduling/publish-scheduler.do'

// Export queue consumer handler
export { handleQueue as queue } from '@/webhooks/queue-consumer'
