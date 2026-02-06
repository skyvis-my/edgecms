import { openapi } from '@elysiajs/openapi'
import { Elysia } from 'elysia'
import { CloudflareAdapter } from 'elysia/adapter/cloudflare-worker'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { collectionsController } from '@/collections/collections.controller'
import { commandsController } from '@/commands/commands.controller'
import { entriesController } from '@/entries/entries.controller'
import { publicController } from '@/public/public.controller'
import { relationsController } from '@/relations/relations.controller'
import { syncController } from '@/sync/sync.controller'

/**
 * Cloudflare Worker environment bindings.
 * These correspond to the bindings defined in wrangler.toml:
 *   - DB: D1 database for content storage
 *   - CACHE: KV namespace for caching
 *   - MEDIA: R2 bucket for media/file storage
 *   - ASSETS: Cloudflare Workers Static Assets (admin SPA)
 */
export interface Env {
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
  ASSETS: Fetcher
  BETTER_AUTH_SECRET?: string
}

/**
 * CMS Worker application.
 *
 * Routing strategy:
 *   - /api/* routes are handled by ElysiaJS (API endpoints)
 *   - All other routes are served by Cloudflare Workers Static Assets
 *     (configured in wrangler.toml [assets] section) which serves
 *     the admin SPA with SPA fallback for client-side routing.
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
  .use(publicController)
  .use(collectionsController)
  .use(commandsController)
  .use(entriesController)
  .use(relationsController)
  .use(syncController)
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
