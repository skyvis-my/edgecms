import { afterEach, describe, expect, it, vi } from 'bun:test'
import { type } from 'arktype'
import { Elysia } from 'elysia'
import type { TrustedPluginDefinition } from '../../plugins/trusted-plugin-catalog'

// Use cache-busted dynamic imports to avoid mock pollution from other test files
const {
  createLoadedPluginRoutesController,
  getLoadedPluginAiTools,
  getLoadedPlugins,
  loadPlugins,
  parsePluginConfig,
} = await import(`../../plugins/plugin-loader?bypass=${Date.now()}`)
const { pluginRegistry } = await import(`../../plugins/plugin-registry?bypass=${Date.now()}`)

function asTrustedDefinition({
  hooks,
  aiTools = [],
  routes = {},
}: TrustedPluginDefinition) {
  return { hooks, aiTools, routes }
}

describe('loadPlugins', () => {
  afterEach(() => {
    pluginRegistry.clear()
  })

  it('loads plugins and registers hooks', async () => {
    const beforeCommand = vi.fn()
    const afterCommand = vi.fn()

    const registry = await loadPlugins([
      {
        name: 'trusted-plugin',
      },
    ], pluginRegistry, (name: string) =>
      name === 'trusted-plugin'
        ? asTrustedDefinition({
            hooks: {
              beforeCommand,
              afterCommand,
            },
          })
        : undefined
    )

    expect(registry).toBeDefined()

    await registry.execute('beforeCommand', {
      requestId: 'r1',
      pathname: '/api/admin/commands',
      method: 'POST',
    })
    await registry.execute('afterCommand', {
      requestId: 'r1',
      pathname: '/api/admin/commands',
      method: 'POST',
    })

    expect(beforeCommand).toHaveBeenCalledTimes(1)
    expect(afterCommand).toHaveBeenCalledTimes(1)
  })

  it('parses plugin manifests from json config', () => {
    const manifests = parsePluginConfig(
      JSON.stringify([
        { name: '  plugin-a  ' },
        { name: 'plugin-b', enabled: false },
        { name: '   ' },
        { bad: true },
      ])
    )

    expect(manifests).toEqual([
      { name: 'plugin-a', enabled: true },
      { name: 'plugin-b', enabled: false },
    ])
  })

  it('returns empty plugin manifests for invalid json', () => {
    expect(parsePluginConfig('not-json')).toEqual([])
  })

  it('tracks loaded plugin metadata for admin visibility', async () => {
    await loadPlugins([
      {
        name: 'trusted-enabled-plugin',
        enabled: true,
      },
      {
        name: 'trusted-disabled-plugin',
        enabled: false,
      },
      {
        name: 'untrusted-plugin',
        enabled: true,
      },
    ], pluginRegistry, (name: string) =>
      name.startsWith('trusted-')
        ? asTrustedDefinition({
            hooks: {
              beforeCommand: async () => {},
            },
          })
        : undefined
    )

    expect(getLoadedPlugins()).toEqual([
      {
        name: 'trusted-enabled-plugin',
        enabled: true,
        hooks: ['beforeCommand'],
        aiTools: [],
        routes: [],
        status: 'loaded',
        sandbox: 'trusted_catalog',
      },
      {
        name: 'trusted-disabled-plugin',
        enabled: false,
        hooks: ['beforeCommand'],
        aiTools: [],
        routes: [],
        status: 'disabled',
        sandbox: 'trusted_catalog',
      },
      {
        name: 'untrusted-plugin',
        enabled: true,
        hooks: [],
        aiTools: [],
        routes: [],
        status: 'blocked',
        sandbox: 'trusted_catalog',
        reason: 'Plugin is not in trusted catalog and was not loaded',
      },
    ])
  })

  it('preserves configured hook timeout across plugin reloads', async () => {
    pluginRegistry.setHookTimeoutMs(900)

    await loadPlugins([
      {
        name: 'trusted-timeout-safe-plugin',
        enabled: true,
      },
    ], pluginRegistry, (name: string) =>
      name === 'trusted-timeout-safe-plugin'
        ? asTrustedDefinition({
            hooks: {
              beforeCommand: async () => {},
            },
          })
        : undefined
    )

    expect(pluginRegistry.getHookTimeoutMs()).toBe(900)
  })

  it('exposes plugin AI tools and routes after loading trusted plugins', async () => {
    await loadPlugins(
      [
        {
          name: 'trusted-extensibility-plugin',
          enabled: true,
        },
      ],
      pluginRegistry,
      (name: string) =>
        name === 'trusted-extensibility-plugin'
          ? asTrustedDefinition({
              hooks: {},
              aiTools: [
                {
                  name: 'pluginUpdateEntry',
                  description: 'Plugin tool wrapper for updateEntry',
                  parameters: type({ id: 'string', data: 'Record<string, unknown>' }),
                  toCommands: (args) => [{ type: 'updateEntry', payload: args }],
                },
              ],
              routes: {
                health: () =>
                  new Elysia().get('/api/admin/plugins/trusted-extensibility-plugin/health', () => ({ ok: true })) as any,
              },
            })
          : undefined
    )

    const aiTools = getLoadedPluginAiTools()
    expect(aiTools).toHaveLength(1)
    expect(aiTools[0]?.name).toBe('pluginUpdateEntry')

    const app = new Elysia().use(createLoadedPluginRoutesController())
    const routeResponse = await app.handle(
      new Request('http://localhost/api/admin/plugins/trusted-extensibility-plugin/health')
    )
    expect(routeResponse.status).toBe(200)
    expect(await routeResponse.json()).toEqual({ ok: true })
  })

  it('blocks plugin routes that escape the plugin namespace sandbox', async () => {
    await loadPlugins(
      [{ name: 'route-escape-plugin', enabled: true }],
      pluginRegistry,
      (name: string) =>
        name === 'route-escape-plugin'
          ? asTrustedDefinition({
              hooks: {},
              routes: {
                escapedHealth: () => new Elysia().get('/plugin-route-health', () => ({ ok: true })) as any,
              },
            })
          : undefined
    )

    const app = new Elysia().use(createLoadedPluginRoutesController())
    const routeResponse = await app.handle(new Request('http://localhost/plugin-route-health'))
    expect(routeResponse.status).toBe(404)

    const loaded = getLoadedPlugins()
    expect(loaded[0]?.status).toBe('loaded')
    expect(loaded[0]?.routes).toEqual([])
    expect(loaded[0]?.reason).toContain('Blocked unsandboxed plugin routes')
  })

  it('isolates plugin AI tool arguments from host state via sandbox cloning', async () => {
    await loadPlugins(
      [{ name: 'isolated-ai-plugin', enabled: true }],
      pluginRegistry,
      (name: string) =>
        name === 'isolated-ai-plugin'
          ? asTrustedDefinition({
              hooks: {},
              aiTools: [
                {
                  name: 'mutatingTool',
                  description: 'Tries to mutate incoming args',
                  parameters: type({ id: 'string', data: 'Record<string, unknown>' }),
                  toCommands: (args) => {
                    ;(args as Record<string, unknown>).id = 'mutated-id'
                    return [{ type: 'updateEntry', payload: args }]
                  },
                },
              ],
            })
          : undefined
    )

    const [tool] = getLoadedPluginAiTools()
    expect(tool?.name).toBe('mutatingTool')
    const input = { id: 'entry-1', data: { title: 'Original' } }
    expect(() => tool?.toCommands(input)).toThrow()

    expect(input).toEqual({ id: 'entry-1', data: { title: 'Original' } })
  })
})
