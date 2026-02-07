import { openapi } from '@elysiajs/openapi'
import { Elysia } from 'elysia'
import { CloudflareAdapter } from 'elysia/adapter/cloudflare-worker'
import { aiController } from '@/ai/ai.controller'
import { assetsController } from '@/assets/assets.controller'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { collectionsController } from '@/collections/collections.controller'
import { commandsController } from '@/commands/commands.controller'
import { entriesController } from '@/entries/entries.controller'
import { publicController } from '@/public/public.controller'
import { relationsController } from '@/relations/relations.controller'
import { syncController } from '@/sync/sync.controller'
import { tenantMiddleware } from '@/tenants/tenant.middleware'
import { tenantsController } from '@/tenants/tenants.controller'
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
const app = new Elysia({ adapter: CloudflareAdapter })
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
  .use(aiController)
  .use(collectionsController)
  .use(commandsController)
  .use(entriesController)
  .use(relationsController)
  .use(syncController)
  .use(versioningController)
  .use(webhooksController)
  .use(assetsController)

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
      .use(versioningController)
      .use(webhooksController)
      .use(assetsController)
      // Tenant-scoped public routes
      .use(publicController)
  )

  .get('/api/health', () => ({
    status: 'ok' as const,
    timestamp: new Date().toISOString(),
  }))
  .get(
    '/api/me',
    ({ user }) => ({
      id: user.id,
      name: user.name,
      email: user.email,
    }),
    { auth: true }
  )
  .compile()

export default app

// Export Durable Object classes
export { PublishScheduler } from '@/scheduling/publish-scheduler.do'

// Export queue consumer handler
export { handleQueue as queue } from '@/webhooks/queue-consumer'
