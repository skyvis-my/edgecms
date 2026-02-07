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
import { webhooksController } from '@/webhooks/webhooks.controller'

export const createApp = () =>
  new Elysia({ adapter: CloudflareAdapter })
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

    // Global routes (backward compatibility for single-tenant deployments)
    .use(publicController)
    .use(aiController)
    .use(collectionsController)
    .use(commandsController)
    .use(entriesController)
    .use(relationsController)
    .use(syncController)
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

export type App = ReturnType<typeof createApp>
