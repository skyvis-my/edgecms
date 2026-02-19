import { Elysia } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { getLoadedPlugins } from './plugin-loader'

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
