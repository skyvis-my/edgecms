import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

/**
 * Route-level privilege gate for the plugin toggle.
 *
 * `PATCH /api/admin/plugins/:pluginName` decides which operator-declared plugin
 * code runs worker-wide (`setPluginEnabled` + `reloadConfiguredPlugins`), so the
 * `mutate`/`GlobalAdminApi` classification that authorization.ts gives a global
 * `editor` is the wrong ceiling for it. The fixture below replaces the real
 * `betterAuthPlugin` macro with an explicit principal injected through headers,
 * mirroring the shape auth.middleware.ts:60-115 derives
 * (`{ user: { id, name, email, emailVerified, role }, session }`).
 *
 * `emailVerified` defaults to FALSE here (absent header = no proof), matching the
 * fail-closed rule in auth/super-admin.ts: an allowlisted email only grants
 * super-admin when the account has proven mailbox control.
 */

const authFixture = new Elysia({ name: 'better-auth' }).macro({
  auth: {
    async derive({ request, status }) {
      const role = request.headers.get('x-test-role')
      if (role === null) return status(401)
      return {
        user: {
          id: `user-${role}`,
          name: `${role}@example.com`,
          email: request.headers.get('x-test-email') ?? `${role}@example.com`,
          emailVerified: request.headers.get('x-test-email-verified') === 'true',
          role,
        },
        session: { id: `session-${role}`, userId: `user-${role}`, role },
      }
    },
  },
})

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: authFixture,
}))

const apiEnv = {
  CACHE: undefined as unknown as KVNamespace,
  EDGE_PLUGINS_JSON: JSON.stringify([{ name: 'audit-trace', enabled: true }]),
  SUPER_ADMIN_EMAILS: '' as string,
  SUPER_ADMIN_DEV_MODE: undefined as string | undefined,
  ENVIRONMENT: undefined as string | undefined,
}

vi.mock('cloudflare:workers', () => ({ env: apiEnv }))

function createKv() {
  const store = new Map<string, string>()
  const puts: Array<[string, string]> = []
  return {
    store,
    puts,
    kv: {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        puts.push([key, value])
        store.set(key, value)
      }),
    } as unknown as KVNamespace,
  }
}

async function buildApp() {
  const pluginRegistryModule = await import(
    `../../plugins/plugin-registry?priv=${Date.now()}-${Math.random()}`
  )
  const { pluginRegistry } = pluginRegistryModule
  mock.module('@/plugins/plugin-registry', () => ({
    ...pluginRegistryModule,
    pluginRegistry,
  }))

  const pluginLoaderModule = await import(
    `../../plugins/plugin-loader?priv=${Date.now()}-${Math.random()}`
  )
  const { getLoadedPlugins, reloadConfiguredPlugins } = pluginLoaderModule
  mock.module('@/plugins/plugin-loader', () => ({
    ...pluginLoaderModule,
    getLoadedPlugins,
    reloadConfiguredPlugins,
  }))

  const { createPluginsController } = await import(
    `../../plugins/plugins.controller?priv=${Date.now()}-${Math.random()}`
  )
  return {
    app: new Elysia().use(createPluginsController()),
    reloadConfiguredPlugins,
    pluginRegistry,
  }
}

function patchRequest(role: string | null, email?: string, emailVerified = false) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (role !== null) headers['x-test-role'] = role
  if (email) headers['x-test-email'] = email
  headers['x-test-email-verified'] = emailVerified ? 'true' : 'false'
  return new Request('http://localhost/api/admin/plugins/audit-trace', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ enabled: false }),
  })
}

describe('plugin toggle privilege level', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiEnv.SUPER_ADMIN_EMAILS = ''
    apiEnv.SUPER_ADMIN_DEV_MODE = undefined
    apiEnv.ENVIRONMENT = undefined
  })

  it('rejects a global editor with 403 and leaves the plugin enabled', async () => {
    const { kv, puts, store } = createKv()
    apiEnv.CACHE = kv
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(patchRequest('editor'))

    expect(response.status).toBe(403)
    expect(puts).toEqual([])
    expect(store.has('plugin:audit-trace:enabled')).toBe(false)

    const body = (await response.json()) as { success: boolean; error?: { code?: string } }
    expect(body.success).toBe(false)
    expect(body.error?.code).toBe('FORBIDDEN')

    const listed = await app.handle(
      new Request('http://localhost/api/admin/plugins', {
        headers: { 'x-test-role': 'editor' },
      })
    )
    expect(listed.status).toBe(200)
    const listBody = (await listed.json()) as {
      data: Array<{ name: string; enabled: boolean; status: string }>
    }
    expect(listBody.data.find((plugin) => plugin.name === 'audit-trace')).toMatchObject({
      enabled: true,
      status: 'loaded',
    })
  })

  it('rejects a global admin and a viewer, which are not instance owners', async () => {
    const { kv, puts } = createKv()
    apiEnv.CACHE = kv
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    expect((await app.handle(patchRequest('admin'))).status).toBe(403)
    expect((await app.handle(patchRequest('viewer'))).status).toBe(403)
    expect(puts).toEqual([])
  })

  it('rejects an unauthenticated caller with 401 without touching plugin state', async () => {
    const { kv, puts } = createKv()
    apiEnv.CACHE = kv
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(patchRequest(null))

    expect(response.status).toBe(401)
    expect(puts).toEqual([])
  })

  it('accepts an instance owner and persists the toggle', async () => {
    const { kv, puts } = createKv()
    apiEnv.CACHE = kv
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(patchRequest('superadmin'))

    expect(response.status).toBe(200)
    expect(puts).toContainEqual(['plugin:audit-trace:enabled', 'false'])

    const body = (await response.json()) as {
      success: boolean
      data: { pluginName: string; enabled: boolean }
    }
    expect(body.success).toBe(true)
    expect(body.data).toEqual({ pluginName: 'audit-trace', enabled: false })
  })

  it('accepts an owner-classified email from SUPER_ADMIN_EMAILS even at editor role', async () => {
    const { kv, puts } = createKv()
    apiEnv.CACHE = kv
    apiEnv.SUPER_ADMIN_EMAILS = 'Owner@Example.com'
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(patchRequest('editor', 'owner@example.com', true))

    expect(response.status).toBe(200)
    expect(puts).toContainEqual(['plugin:audit-trace:enabled', 'false'])
  })

  // r6-e-f-superadmin-email: the allowlist alone is not ownership. An account
  // that registered the configured address without verifying it must not be able
  // to flip worker-wide plugin code.
  it('denies an allowlisted email whose mailbox is not verified', async () => {
    const { kv, puts } = createKv()
    apiEnv.CACHE = kv
    apiEnv.SUPER_ADMIN_EMAILS = 'Owner@Example.com'
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(patchRequest('editor', 'owner@example.com', false))

    expect(response.status).toBe(403)
    expect(puts).toEqual([])
  })

  it('denies a non-owner email when SUPER_ADMIN_EMAILS is configured', async () => {
    const { kv, puts } = createKv()
    apiEnv.CACHE = kv
    apiEnv.SUPER_ADMIN_EMAILS = 'owner@example.com'
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(patchRequest('editor', 'someone-else@example.com'))

    expect(response.status).toBe(403)
    expect(puts).toEqual([])
  })

  it('keeps the read route reachable by a global editor', async () => {
    const { kv } = createKv()
    apiEnv.CACHE = kv
    const { app, reloadConfiguredPlugins, pluginRegistry } = await buildApp()
    await reloadConfiguredPlugins(apiEnv.EDGE_PLUGINS_JSON, pluginRegistry, { kv })

    const response = await app.handle(
      new Request('http://localhost/api/admin/plugins', {
        headers: { 'x-test-role': 'editor' },
      })
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: Array<{ name: string }> }
    expect(body.data.map((plugin) => plugin.name)).toContain('audit-trace')
  })
})
