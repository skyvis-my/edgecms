import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

vi.mock('cloudflare:workers', () => ({
  env: {},
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia(),
}))

describe('pluginsController', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns loaded plugin manifests for admin UI', async () => {
    const { loadPlugins } = await import('../../plugins/plugin-loader')
    await loadPlugins([
      {
        name: 'audit-trace',
        enabled: true,
      },
      {
        name: 'legacy-plugin',
        enabled: false,
      },
      {
        name: 'unknown-plugin',
        enabled: true,
      },
    ])

    const { pluginsController } = await import(
      `../../plugins/plugins.controller?bypass=${Date.now()}`
    )
    const app = new Elysia().use(pluginsController)

    const response = await app.handle(new Request('http://localhost/api/admin/plugins'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      success: boolean
      data: Array<{
        name: string
        enabled: boolean
        hooks: string[]
        aiTools: string[]
        routes: string[]
        status: 'loaded' | 'blocked' | 'disabled'
        sandbox: 'trusted_catalog'
        reason?: string
      }>
    }
    expect(body.success).toBe(true)
    expect(body.data).toEqual([
      {
        name: 'audit-trace',
        enabled: true,
        hooks: ['beforeCommand', 'afterCommand', 'beforeAiCommand'],
        aiTools: ['pluginUpdateEntry'],
        routes: ['health'],
        status: 'loaded',
        sandbox: 'trusted_catalog',
      },
      {
        name: 'legacy-plugin',
        enabled: false,
        hooks: [],
        aiTools: [],
        routes: [],
        status: 'disabled',
        sandbox: 'trusted_catalog',
      },
      {
        name: 'unknown-plugin',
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
})
