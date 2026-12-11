import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminAllowlistConfigured,
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import { isDevEnvironment, type Env } from '@/env'
import { getLoadedPlugins, type PluginRuntime, reloadConfiguredPlugins } from './plugin-loader'
import { pluginRegistry } from './plugin-registry'

/**
 * Instance-owner guard for the toggle. Mirrors the file-local `superAdminRoute`
 * in tenants.controller.ts: enabling a plugin changes which operator-declared
 * code runs worker-wide, which is not a content action, so the `mutate` /
 * GlobalAdminApi classification that a global `editor` satisfies is too low a
 * ceiling for it. Kept local on purpose — extracting a shared guard for two
 * call sites would be a cross-cutting framework, not a reuse win.
 */
const instanceOwnerRoute = {
  auth: true,
  beforeHandle({
    user,
    set,
  }: {
    user?: { email: string; role?: unknown }
    set: { status?: number | string | unknown }
  }) {
    if (!user) {
      set.status = 401
      return {
        success: false as const,
        error: { code: 'UNAUTHORIZED' as const, message: 'Unauthorized' },
      }
    }

    const workerEnv = env as unknown as Env
    const superAdminEmails = parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS)
    const allowDevMode =
      workerEnv.SUPER_ADMIN_DEV_MODE === 'true' && isDevEnvironment(workerEnv)

    if (hasSuperAdminRole(user.role)) {
      return
    }

    // Fail closed unless dev mode is explicitly enabled inside a dev environment.
    // "Nothing configured" stays a distinct answer from "you are not the admin".
    if (!hasSuperAdminAllowlistConfigured(superAdminEmails)) {
      if (allowDevMode) {
        return
      }
      set.status = 403
      return {
        success: false as const,
        error: {
          code: 'FORBIDDEN' as const,
          message: 'Super-admin access is not configured. Set SUPER_ADMIN_EMAILS.',
        },
      }
    }

    // Allowlisted AND verified (r6-e-f-superadmin-email).
    if (!isSuperAdminEmail(superAdminEmailSubject(user), superAdminEmails)) {
      set.status = 403
      return {
        success: false as const,
        error: { code: 'FORBIDDEN' as const, message: 'Super-admin access required' },
      }
    }
  },
}

export function createPluginsController(runtime?: PluginRuntime) {
  return new Elysia({ prefix: '/api/admin/plugins' })
    .use(betterAuthPlugin)
    .get('/', { auth: true }, () => ({
      success: true as const,
      data: getLoadedPlugins(runtime),
    }))
    .patch('/:pluginName', {
      ...instanceOwnerRoute,
      body: t.Object({
        enabled: t.Boolean(),
      }, { additionalProperties: false } ),
    }, async ({ params, body }) => {
      const { pluginName } = params
      const { enabled } = body
      const apiEnv = env as Env
      const kv = apiEnv.CACHE
    
      const reg = runtime?.registry ?? pluginRegistry
      await reg.setPluginEnabled(kv, pluginName, enabled)
      if (runtime) {
        await runtime.reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, { kv })
      } else {
        await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, reg, { kv })
      }
    
      return {
        success: true as const,
        data: { pluginName, enabled },
      }
    })
}

export const pluginsController = createPluginsController()
