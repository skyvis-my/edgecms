import type { HookName, PluginHook, PluginHookContext } from '@edgecms/plugin-sdk'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'

export type { HookName }
const DEFAULT_HOOK_TIMEOUT_MS = 250

export class PluginRegistry {
  private hooks = new Map<HookName, PluginHook[]>()
  private hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS

  register(hook: HookName, handler: PluginHook) {
    const handlers = this.hooks.get(hook) ?? []
    handlers.push(handler)
    this.hooks.set(hook, handlers)
  }

  setHookTimeoutMs(timeoutMs: number) {
    this.hookTimeoutMs = Math.max(0, Math.floor(timeoutMs))
  }

  getHookTimeoutMs() {
    return this.hookTimeoutMs
  }

  private async executeHookWithTimeout(
    hook: HookName,
    handler: PluginHook,
    ctx: PluginHookContext
  ) {
    const hookContext = Object.freeze({ ...ctx })
    try {
      if (this.hookTimeoutMs <= 0) {
        await handler(hookContext)
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            handler(hookContext),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(new Error(`Plugin hook timed out after ${this.hookTimeoutMs}ms`))
              }, this.hookTimeoutMs)
            }),
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      incrementMetric('plugin_hook_runs_total', { hook, status: 'success' })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const status = message.includes('timed out') ? 'timeout' : 'failed'
      incrementMetric('plugin_hook_runs_total', { hook, status })
      throw err
    }
  }

  async execute(hook: HookName, ctx: PluginHookContext) {
    const handlers = this.hooks.get(hook) ?? []
    for (const handler of handlers) {
      await this.executeHookWithTimeout(hook, handler, ctx)
    }
  }

  /**
   * Read the KV override for `plugin:<name>:enabled`.
   *
   * Policy (each branch is counted with `plugin_enabled_lookup_total` and logged):
   * - explicit record present -> use it (`JSON.parse(raw) === true`).
   * - clean miss (`raw === null`) -> enabled, i.e. the `EDGE_PLUGINS_JSON` manifest
   *   stays the source of truth. This is the one remaining fail-open branch and it is
   *   deliberate: nothing in this codebase writes an `enabled` record at install time
   *   (the only writer is `setPluginEnabled`, reached from PATCH /api/admin/plugins/:name),
   *   so a missing key is the *normal* state of every never-toggled plugin. Flipping it to
   *   deny would disable every plugin on a fresh/emptied namespace and contradicts the
   *   pinned contract in src/tests/plugins/plugins.controller-privilege.test.ts
   *   ("rejects a global editor with 403 and leaves the plugin enabled"). Residual risk:
   *   a namespace wipe silently re-enables a plugin an operator had disabled. The honest
   *   fix is a durable install-time tombstone (or a D1 plugin-state row), which needs a
   *   write surface that does not exist yet.
   * - unreadable state (no KV binding, `kv.get` missing or throwing) -> DISABLED.
   *   A KV outage must not 500 the load path, and it must not read as "enabled" either:
   *   an operator's disable record is indistinguishable from an eviction here, so the
   *   safe reading of "we cannot tell" is "do not mount the plugin".
   * - stored value that is not parseable JSON -> DISABLED (corrupt state, same reasoning).
   *
   * No in-process caching happens in this class, so a successful `setPluginEnabled`
   * followed by a reload takes effect immediately.
   */
  async isPluginEnabled(kv: KVNamespace, pluginName: string): Promise<boolean> {
    const key = `plugin:${pluginName}:enabled`
    let raw: unknown
    try {
      if (!kv || typeof kv.get !== 'function') {
        throw new Error('KV binding is not configured')
      }
      raw = await kv.get(key)
    } catch (err) {
      incrementMetric('plugin_enabled_lookup_total', { outcome: 'error' })
      logger.warn('plugin_enabled_kv_read_failed', {
        pluginName,
        key,
        error: err instanceof Error ? err.message : String(err),
        fallback: 'disabled',
      })
      return false
    }

    if (raw === null || raw === undefined) {
      incrementMetric('plugin_enabled_lookup_total', { outcome: 'missing' })
      logger.warn('plugin_enabled_state_missing', {
        pluginName,
        key,
        decision: 'manifest_default_enabled',
      })
      return true
    }

    if (typeof raw !== 'string') {
      incrementMetric('plugin_enabled_lookup_total', { outcome: 'corrupt' })
      logger.warn('plugin_enabled_value_corrupt', { pluginName, key, fallback: 'disabled' })
      return false
    }

    try {
      return JSON.parse(raw) === true
    } catch {
      incrementMetric('plugin_enabled_lookup_total', { outcome: 'corrupt' })
      logger.warn('plugin_enabled_value_corrupt', { pluginName, key, fallback: 'disabled' })
      return false
    }
  }

  async setPluginEnabled(kv: KVNamespace, pluginName: string, enabled: boolean): Promise<void> {
    await kv.put(`plugin:${pluginName}:enabled`, JSON.stringify(enabled))
  }

  clear() {
    this.hooks.clear()
    this.hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS
  }
}

export function createPluginRegistry(initialTimeoutMs?: number): PluginRegistry {
  const registry = new PluginRegistry()
  if (typeof initialTimeoutMs === 'number') {
    registry.setHookTimeoutMs(initialTimeoutMs)
  }
  return registry
}

export const pluginRegistry = createPluginRegistry()
;(pluginRegistry as unknown as { createRegistry?: unknown }).createRegistry = createPluginRegistry

