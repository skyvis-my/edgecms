import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { getLoadedPlugins } from './plugin-loader'
import { pluginRegistry } from './plugin-registry'

export const pluginsController = new Elysia({ prefix: '/api/admin/plugins' })
  .use(betterAuthPlugin)
  .get(
    '/',
    () => ({
      success: true as const,
      data: getLoadedPlugins(),
    }),
    { auth: true }
  )
  .patch(
    '/:pluginName',
    async ({ params, body }) => {
      const { pluginName } = params
      const { enabled } = body
      const kv = (env as Env).CACHE

      await pluginRegistry.setPluginEnabled(kv, pluginName, enabled)

      return {
        success: true as const,
        data: { pluginName, enabled },
      }
    },
    {
      auth: true,
      body: t.Object({
        enabled: t.Boolean(),
      }),
    }
  )
