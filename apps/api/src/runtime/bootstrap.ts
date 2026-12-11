import { initializeWebhookProducerIfNeeded } from '@/commands/commands.controller'
import { validateAuthPolicyEnv } from '@/auth/auth-policies'
import {
  PLACEHOLDER_AUTH_SECRET_MESSAGE,
  isPlaceholderAuthSecret,
  assertOptionalJwtHs256Secret,
} from '@/auth/secret-placeholders'
import type { Env } from '@/env'
import { createDefaultMetricSink, setMetricSink } from '@/observability/metrics'
import {
  getLoadedPlugins,
  type PluginRuntime,
  reloadConfiguredPlugins,
} from '@/plugins/plugin-loader'
import { type PluginRegistry, pluginRegistry } from '@/plugins/plugin-registry'
import { eventBus } from '@/webhooks/event-bus'
import { setD1QueryLoggingEnabled } from '@/database/query-logger'

async function resolveEnv(explicitEnv?: Env): Promise<Env> {
  if (explicitEnv) return explicitEnv
  try {
    const cf = await import('cloudflare:workers')
    return (cf.env ?? {}) as Env
  } catch {
    return {} as Env
  }
}

export function parsePluginHookTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return undefined
  return parsed
}

export type BootstrapOptions = {
  env?: Env
  pluginRegistry?: PluginRegistry
  pluginRuntime?: PluginRuntime
  configureMetrics?: boolean
}

export type BootstrapResult = {
  bootstrapped: boolean
  pluginsLoaded: number
}

export async function bootstrapApp(options: BootstrapOptions = {}): Promise<BootstrapResult> {
  const targetEnv = await resolveEnv(options.env)
  if (!targetEnv.BETTER_AUTH_SECRET || targetEnv.BETTER_AUTH_SECRET.trim().length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be configured and at least 32 characters long')
  }
  if (isPlaceholderAuthSecret(targetEnv.BETTER_AUTH_SECRET)) {
    throw new Error(`BETTER_AUTH_SECRET ${PLACEHOLDER_AUTH_SECRET_MESSAGE}`)
  }
  validateAuthPolicyEnv(targetEnv)
  assertOptionalJwtHs256Secret(targetEnv.JWT_HS256_SECRET, targetEnv.BETTER_AUTH_SECRET)
  // Opt-in D1 query logging: set only after every validation throw above,
  // so a failed boot never leaves an isolate logging queries it refuses.
  setD1QueryLoggingEnabled(targetEnv.EDGE_DEBUG_QUERIES === 'true')

  if (options.configureMetrics !== false) {
    setMetricSink(createDefaultMetricSink(targetEnv))
  }

  const registry = options.pluginRegistry ?? options.pluginRuntime?.registry ?? pluginRegistry
  const configuredPluginHookTimeoutMs = parsePluginHookTimeoutMs(targetEnv.EDGE_PLUGIN_HOOK_TIMEOUT_MS)
  if (configuredPluginHookTimeoutMs !== undefined) {
    registry.setHookTimeoutMs(configuredPluginHookTimeoutMs)
  }

  if (options.pluginRuntime) {
    await options.pluginRuntime.reloadConfiguredPlugins(targetEnv.EDGE_PLUGINS_JSON, {
      kv: targetEnv.CACHE,
    })
  } else {
    await reloadConfiguredPlugins(targetEnv.EDGE_PLUGINS_JSON, registry, {
      kv: targetEnv.CACHE,
    })
  }

  initializeWebhookProducerIfNeeded(targetEnv, eventBus)

  return {
    bootstrapped: true,
    pluginsLoaded: getLoadedPlugins(options.pluginRuntime).length,
  }
}

let workerBootstrapped = false
let bootstrapPromise: Promise<void> | null = null

export async function ensureWorkerBootstrapped(workerEnv?: Env): Promise<void> {
  if (workerBootstrapped) return
  // The flag is set only AFTER bootstrap succeeds (and the in-flight promise
  // is shared by concurrent first requests): setting it before the await
  // would strand every later request in degraded mode when bootstrap throws
  // (e.g. a misconfigured secret), instead of retrying and failing loudly.
  bootstrapPromise ??= bootstrapApp({ env: workerEnv }).then(
    () => {
      workerBootstrapped = true
      bootstrapPromise = null
    },
    (err) => {
      bootstrapPromise = null
      workerBootstrapped = false
      throw err
    }
  )
  await bootstrapPromise
}

export function resetWorkerBootstrapStateForTests(): void {
  workerBootstrapped = false
  bootstrapPromise = null
}
