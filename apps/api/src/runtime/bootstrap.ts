import { initializeWebhookProducerIfNeeded } from '@/commands/commands.controller'
import { type Env, validateEnvBindings } from '@/env'
import {
  getLoadedPlugins,
  type PluginRuntime,
  reloadConfiguredPlugins,
} from '@/plugins/plugin-loader'
import { type PluginRegistry, pluginRegistry } from '@/plugins/plugin-registry'
import { eventBus } from '@/webhooks/event-bus'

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
  /**
   * Retained for API compatibility. Metric sink wiring is owned by the
   * observability layer; bootstrap no longer installs a KV-backed sink
   * (per-increment kv.put was a cost/latency hazard on every metric).
   */
  configureMetrics?: boolean
}

export type BootstrapResult = {
  bootstrapped: boolean
  pluginsLoaded: number
}

export async function bootstrapApp(options: BootstrapOptions = {}): Promise<BootstrapResult> {
  const targetEnv = await resolveEnv(options.env)
  validateEnvBindings(targetEnv)
  if (!targetEnv.BETTER_AUTH_SECRET || targetEnv.BETTER_AUTH_SECRET.trim().length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be configured and at least 32 characters long')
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

/**
 * Shared in-flight bootstrap promises keyed by env object. Concurrent first
 * requests await the SAME initialization instead of skipping it, and a failed
 * boot clears its entry so the next request retries (no self-poisoning).
 * WeakMap keeps per-env entries from leaking across isolates/tests.
 */
let bootstrapByEnv = new WeakMap<Env, Promise<void>>()
let anonymousBootstrap: Promise<void> | undefined

export async function ensureWorkerBootstrapped(workerEnv?: Env): Promise<void> {
  if (workerEnv) {
    const existing = bootstrapByEnv.get(workerEnv)
    if (existing) return existing
    const promise = (async () => {
      try {
        await bootstrapApp({ env: workerEnv })
      } catch (error) {
        bootstrapByEnv.delete(workerEnv)
        throw error
      }
    })()
    bootstrapByEnv.set(workerEnv, promise)
    return promise
  }
  if (anonymousBootstrap) return anonymousBootstrap
  anonymousBootstrap = (async () => {
    try {
      await bootstrapApp()
    } catch (error) {
      anonymousBootstrap = undefined
      throw error
    }
  })()
  return anonymousBootstrap
}

export function resetWorkerBootstrapStateForTests(): void {
  bootstrapByEnv = new WeakMap()
  anonymousBootstrap = undefined
}
