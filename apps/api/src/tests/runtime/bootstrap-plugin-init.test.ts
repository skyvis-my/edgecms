import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Env } from '@/env'

const pluginKvGets: string[] = []

const mockWorkerEnv = {
  DB: {
    prepare: vi.fn(() => ({
      bind: vi.fn().mockReturnThis(),
      first: vi.fn(async () => null),
      all: vi.fn(async () => ({ results: [] })),
      run: vi.fn(async () => ({ success: true })),
    })),
  } as unknown as D1Database,
  CACHE: {
    get: vi.fn(async (key: string) => {
      if (key.startsWith('plugin:')) pluginKvGets.push(key)
      return null
    }),
    put: vi.fn(async () => {}),
  } as unknown as KVNamespace,
  MEDIA: {} as R2Bucket,
  ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
  PUBLISH_SCHEDULER: {} as DurableObjectNamespace,
  WEBHOOK_QUEUE: {} as Queue,
  BETTER_AUTH_SECRET: 'test'.repeat(10),
  EDGE_PLUGINS_JSON: JSON.stringify([{ name: 'audit-trace', enabled: true }]),
}

mock.module('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

mock.module('@/auth/auth', () => {
  const authModule = {
    createAuth: vi.fn(() => ({
      handler: vi.fn(() => new Response('Not Found', { status: 404 })),
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'admin-1', role: 'admin' },
          session: { id: 'sess-1' },
        })),
      },
    })),
  }
  return {
    ...authModule,
    createAuthForEnv: (env: { DB: unknown; BETTER_AUTH_SECRET?: string }, baseURL: string) =>
      (authModule.createAuth as (...args: unknown[]) => unknown)(env.DB, {
        secret: env.BETTER_AUTH_SECRET,
        baseURL,
      }),
  }
})

// R16 P1: privileged claims fresh-verified; fixture user really is admin.
mock.module('@/users/users.repository', () => ({
  usersRepository: {
    findRoleById: vi.fn(async () => 'admin'),
  },
}))

const { ensureWorkerBootstrapped, resetWorkerBootstrapStateForTests } =
  await import('@/runtime/bootstrap')

await import('@/app')
const { getLoadedPlugins, clearLoadedPlugins } = await import('@/plugins/plugin-loader')

const mainModule = await import('@/main')
const importReads = [...pluginKvGets]

describe('runtime bootstrap is the sole plugin initializer', () => {
  beforeEach(() => {
    resetWorkerBootstrapStateForTests()
    clearLoadedPlugins()
    pluginKvGets.length = 0
    mockWorkerEnv.BETTER_AUTH_SECRET = 'test'.repeat(10)
    mockWorkerEnv.EDGE_PLUGINS_JSON = JSON.stringify([{ name: 'audit-trace', enabled: true }])
  })

  it('imports the app and serves liveness without reading plugin KV', async () => {
    expect(importReads).toEqual([])
    const getResponse = await mainModule.default.fetch(
      new Request('http://localhost/api/health/live')
    )
    expect(getResponse.status).toBe(200)
    const headResponse = await mainModule.default.fetch(
      new Request('http://localhost/api/health/live', { method: 'HEAD' })
    )
    expect(headResponse.status).toBe(200)
    expect(pluginKvGets).toEqual([])
  })

  it('initializes plugins exactly once under concurrent first requests', async () => {
    await Promise.all(
      Array.from({ length: 5 }, () =>
        ensureWorkerBootstrapped(mockWorkerEnv as unknown as Env)
      )
    )
    expect(pluginKvGets).toEqual(['plugin:audit-trace:enabled'])
    expect(getLoadedPlugins().map((plugin) => plugin.name)).toEqual(['audit-trace'])
  })

  it('retries bootstrap after a failed attempt', async () => {
    await expect(
      ensureWorkerBootstrapped({
        ...mockWorkerEnv,
        BETTER_AUTH_SECRET: 'short',
      } as unknown as Env)
    ).rejects.toThrow('BETTER_AUTH_SECRET')
    expect(pluginKvGets).toEqual([])

    await ensureWorkerBootstrapped(mockWorkerEnv as unknown as Env)
    expect(pluginKvGets).toEqual(['plugin:audit-trace:enabled'])
    expect(getLoadedPlugins().map((plugin) => plugin.name)).toEqual(['audit-trace'])
  })

  it('serves configured plugin routes on the first real Worker request', async () => {
    const response = await mainModule.default.fetch(
      new Request('http://localhost/api/admin/plugins/audit-trace/health'), mockWorkerEnv
    )
    expect(pluginKvGets).toEqual(['plugin:audit-trace:enabled'])
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: { plugin: 'audit-trace' } })
  })

  it('keeps unconfigured and KV-disabled routes unavailable', async () => {
    const disabled = { ...mockWorkerEnv, CACHE: {
      ...mockWorkerEnv.CACHE,
      get: async (key: string) => key === 'plugin:audit-trace:enabled' ? 'false' : null,
    } }
    for (const name of ['audit-trace', 'seo-metadata']) {
      const response = await mainModule.default.fetch(
        new Request(`http://localhost/api/admin/plugins/${name}/health`), disabled
      )
      expect(response.status).toBe(404)
    }
  })

  it('bootstraps plugins before handling queue batches', async () => {
    await mainModule.default.queue(
      { messages: [] },
      mockWorkerEnv as unknown as Env,
      {}
    )
    expect(pluginKvGets).toEqual(['plugin:audit-trace:enabled'])
    expect(getLoadedPlugins().map((plugin) => plugin.name)).toEqual(['audit-trace'])
  })
})
