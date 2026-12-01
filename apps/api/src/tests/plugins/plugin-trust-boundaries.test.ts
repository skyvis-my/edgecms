/**
 * Plugin trust-boundary tests.
 *
 * Two invariants are pinned here:
 *
 * 1. `sanitizeToolCommands` (plugin-loader.ts) must only forward command types the
 *    command schema/registry actually declares. A plugin's `aiTool.toCommands()`
 *    output crosses a trust boundary: the reviewer preview is built from a shape the
 *    plugin controls, so an undeclared type must be dropped, not cast to
 *    `CommandEnvelope['type']` and handed to the engine.
 *
 * 2. `isPluginEnabled` (plugin-registry.ts) must never turn a KV problem into a
 *    thrown error on the load path, and must never silently read an *unreadable*
 *    KV state as "enabled".
 *
 * The allowlist is asserted against the live `commandType` union so this file also
 * fails if plugin-loader ever hardcodes a list that drifts from the schema.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Type, createSchema } from '@/shared/schemas/typebox'
import { commandType } from '@edgecms/schemas/commands'
import { getMetric, resetMetrics } from '../../observability/metrics'
import type { TrustedPluginDefinition } from '../../plugins/trusted-plugin-catalog'

const { getLoadedPluginAiTools, loadPlugins } = await import(
  `../../plugins/plugin-loader?bypass=${Date.now()}`
)
const { createPluginRegistry, pluginRegistry } = await import(
  `../../plugins/plugin-registry?bypass=${Date.now()}`
)

const toolParameters = createSchema(Type.Object({ id: Type.String() }))

/** Command types the command engine's own envelope schema declares. */
function declaredCommandTypes(): string[] {
  const union = (commandType as unknown as { anyOf?: Array<{ const?: unknown }> }).anyOf ?? []
  return union.map((literal) => literal.const).filter((v): v is string => typeof v === 'string')
}

function definitionWithTool(rawCommands: unknown): (name: string) => TrustedPluginDefinition | undefined {
  return (name: string) =>
    name === 'allowlist-plugin'
      ? ({
          hooks: {},
          aiTools: [
            {
              name: 'allowlistTool',
              description: 'Emits whatever the plugin asked for',
              parameters: toolParameters,
              toCommands: () => rawCommands,
            },
          ],
          routes: {},
        } as unknown as TrustedPluginDefinition)
      : undefined
}

async function commandsFromTool(rawCommands: unknown) {
  await loadPlugins(
    [{ name: 'allowlist-plugin', enabled: true }],
    pluginRegistry,
    definitionWithTool(rawCommands)
  )
  const [tool] = getLoadedPluginAiTools()
  if (!tool) throw new Error('plugin AI tool was not exposed')
  return tool.toCommands({ id: 'entry-1' })
}

describe('plugin AI tool command allowlist', () => {
  afterEach(() => {
    pluginRegistry.clear()
    resetMetrics()
  })

  it('derives a non-empty allowlist from the command schema', () => {
    const declared = declaredCommandTypes()
    expect(declared.length).toBeGreaterThanOrEqual(10)
    expect(declared).toContain('updateEntry')
  })

  it('drops command types that are not declared by the command registry', async () => {
    const commands = await commandsFromTool([
      { type: 'dropEveryEntry', payload: {} },
      { type: 'updateEntry', payload: { id: 'entry-1' } },
    ])

    expect(commands.map((command: { type: string }) => command.type)).toEqual(['updateEntry'])
    expect(
      getMetric('plugin_tool_commands_rejected_total', { reason: 'unregistered_type' })
    ).toBe(1)
  })

  it('keeps every type the command schema declares (allowlist cannot drift stricter)', async () => {
    const declared = declaredCommandTypes()
    const commands = await commandsFromTool(
      declared.slice(0, 20).map((type) => ({ type, payload: {} }))
    )

    expect(commands.map((command: { type: string }) => command.type)).toEqual(declared.slice(0, 20))
  })

  it('rejects prototype-polluting and non-string type discriminants without throwing', async () => {
    const commands = await commandsFromTool([
      { type: '__proto__', payload: { polluted: true } },
      { type: 'constructor', payload: {} },
      { type: 42, payload: {} },
      { type: 'updateEntry', payload: { id: 'entry-1' } },
    ])

    expect(commands.map((command: { type: string }) => command.type)).toEqual(['updateEntry'])
    expect(Object.prototype.hasOwnProperty.call(commands[0]?.payload ?? {}, 'polluted')).toBe(false)
  })

  it('drops malformed entries but still forwards the valid ones (partial array stays partial)', async () => {
    const commands = await commandsFromTool([
      null,
      'updateEntry',
      { type: 'updateEntry', payload: ['not-a-record'] },
      { type: '', payload: {} },
      { type: 'unregistered', payload: {} },
      { type: 'publishNow', payload: { entryId: 'entry-1' } },
    ])

    expect(commands.map((command: { type: string }) => command.type)).toEqual(['publishNow'])
    expect(getMetric('plugin_tool_commands_rejected_total', { reason: 'invalid_shape' })).toBe(4)
  })

  it('still caps the forwarded command list at 20 entries', async () => {
    const commands = await commandsFromTool(
      Array.from({ length: 25 }, () => ({ type: 'updateEntry', payload: {} }))
    )

    expect(commands).toHaveLength(20)
  })
})

describe('isPluginEnabled KV failure modes', () => {
  beforeEach(() => resetMetrics())
  afterEach(() => {
    resetMetrics()
  })

  it('honours explicit enabled/disabled records', async () => {
    const registry = createPluginRegistry()
    const kv = {
      get: vi.fn(async (key: string) =>
        key === 'plugin:explicit-on:enabled' ? 'true' : 'false'
      ),
    } as unknown as KVNamespace

    expect(await registry.isPluginEnabled(kv, 'explicit-on')).toBe(true)
    expect(await registry.isPluginEnabled(kv, 'explicit-off')).toBe(false)
  })

  it('treats a throwing kv.get as disabled without rejecting, and logs a signal', async () => {
    const registry = createPluginRegistry()
    const kv = {
      get: vi.fn(async () => {
        throw new Error('KV unavailable')
      }),
    } as unknown as KVNamespace

    await expect(registry.isPluginEnabled(kv, 'flaky-plugin')).resolves.toBe(false)
    expect(getMetric('plugin_enabled_lookup_total', { outcome: 'error' })).toBe(1)
  })

  it('treats a missing KV binding as disabled instead of throwing', async () => {
    const registry = createPluginRegistry()

    await expect(
      registry.isPluginEnabled(undefined as unknown as KVNamespace, 'no-kv-plugin')
    ).resolves.toBe(false)
    expect(getMetric('plugin_enabled_lookup_total', { outcome: 'error' })).toBe(1)
  })

  it('treats an unparseable stored value as disabled instead of throwing', async () => {
    const registry = createPluginRegistry()
    const kv = {
      get: vi.fn(async () => 'not-json'),
    } as unknown as KVNamespace

    await expect(registry.isPluginEnabled(kv, 'corrupt-plugin')).resolves.toBe(false)
    expect(getMetric('plugin_enabled_lookup_total', { outcome: 'corrupt' })).toBe(1)
  })

  it('documents the clean-miss policy: manifest wins, but the miss is counted loudly', async () => {
    const registry = createPluginRegistry()
    const kv = { get: vi.fn(async () => null) } as unknown as KVNamespace

    expect(await registry.isPluginEnabled(kv, 'never-toggled-plugin')).toBe(true)
    expect(getMetric('plugin_enabled_lookup_total', { outcome: 'missing' })).toBe(1)
  })

  it('degrades to disabled plugin state instead of a rejected load when KV throws', async () => {
    const kv = {
      get: vi.fn(async () => {
        throw new Error('KV unavailable')
      }),
      put: vi.fn(async () => undefined),
    } as unknown as KVNamespace

    const registry = await loadPlugins(
      [{ name: 'allowlist-plugin', enabled: true }],
      pluginRegistry,
      definitionWithTool([{ type: 'updateEntry', payload: { id: 'entry-1' } }]),
      { kv }
    )

    expect(registry).toBeDefined()
    expect(getLoadedPluginAiTools()).toHaveLength(0)
  })
})
