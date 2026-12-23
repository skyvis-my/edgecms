import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminUser,
  parseSuperAdminEmails,
} from '@/auth/super-admin'
import { createDb } from '@/database/db'
import { usersRepository } from '@/users/users.repository'

/**
 * R16 P2 (MAIN instanceOwnerRoute parity): toggling a plugin changes which
 * operator-declared code runs worker-wide — instance-owner ceiling, not the
 * editor-satisfiable mutate classification. Email/dev legs are verified
 * proofs; the role leg is fresh-verified against D1, fail-closed.
 */
/**
 * R38 P3: the plugin list exposes instance-global state (which operator
 * plugins are loaded/enabled). The toggle stays instance-owner-only, but
 * the read side was `auth: true` only, so any tenant member (plain account,
 * global role `user`) could enumerate it via the tenant-mounted list.
 * Require a recognized global role for reads; tenant membership alone
 * (role `user`) gets 403. Editors keep read access (codified privilege
 * test: toggle 403s, list stays reachable for global editors).
 */
const GLOBAL_READ_ROLES = new Set(['superadmin', 'admin', 'editor'])
const globalReadRoute = {
  auth: true,
  async beforeHandle({
    user,
    set,
  }: {
    user?: { id?: unknown; email: string; emailVerified?: boolean | null; role?: unknown }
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
    const { id: _userId, ...userWithoutRole } = user
    if (isSuperAdminUser({ ...userWithoutRole, role: undefined }, workerEnv)) {
      return
    }
    // R39 P2-32: fresh-read the role (the cached claim alone admitted every
    // default `viewer` account). Unreadable/missing fails closed.
    const freshRole =
      typeof user.id === 'string'
        ? await usersRepository
            .findRoleById(createDb(workerEnv.DB), user.id)
            .catch(() => undefined)
        : undefined
    if (freshRole && GLOBAL_READ_ROLES.has(freshRole)) {
      return
    }
    set.status = 403
    return {
      success: false as const,
      error: { code: 'FORBIDDEN' as const, message: 'Global role required' },
    }
  },
}

const instanceOwnerRoute = {
  auth: true,
  async beforeHandle({
    user,
    set,
  }: {
    user?: { id?: unknown; email: string; emailVerified?: boolean | null; role?: unknown }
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
    const { id: _userId, ...userWithoutRole } = user
    if (isSuperAdminUser({ ...userWithoutRole, role: undefined }, workerEnv)) {
      return
    }
    if (hasSuperAdminRole(user.role) && typeof user.id === 'string') {
      const freshRole = await usersRepository
        .findRoleById(createDb(workerEnv.DB), user.id)
        .catch(() => undefined)
      if (freshRole && hasSuperAdminRole(freshRole)) {
        return
      }
    }
    if (parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS).length === 0) {
      set.status = 403
      return {
        success: false as const,
        error: {
          code: 'FORBIDDEN' as const,
          message: 'Super-admin access is not configured. Set SUPER_ADMIN_EMAILS.',
        },
      }
    }
    set.status = 403
    return {
      success: false as const,
      error: { code: 'FORBIDDEN' as const, message: 'Super-admin access required' },
    }
  },
}


import type { Env } from '@/env'
import { getLoadedPlugins, type PluginRuntime, reloadConfiguredPlugins } from './plugin-loader'
import { pluginRegistry } from './plugin-registry'

export function createPluginsController(runtime?: PluginRuntime) {
  return new Elysia({ prefix: '/api/admin/plugins' })
    .use(betterAuthPlugin)
    .get('/', { ...globalReadRoute }, () => ({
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
