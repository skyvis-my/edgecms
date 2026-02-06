import { openapi } from '@elysiajs/openapi'
import { Elysia } from 'elysia'
import { CloudflareAdapter } from 'elysia/adapter/cloudflare-worker'

/**
 * Cloudflare Worker environment bindings.
 * These correspond to the bindings defined in wrangler.toml:
 *   - DB: D1 database for content storage
 *   - CACHE: KV namespace for caching
 *   - MEDIA: R2 bucket for media/file storage
 */
export interface Env {
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
}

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
  .get('/api/health', () => ({
    status: 'ok' as const,
    timestamp: new Date().toISOString(),
  }))
  .get('/', ({ redirect }) => redirect('/api/docs'))
  .compile()

export default app
