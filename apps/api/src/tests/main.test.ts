import { afterAll, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { __resetRateLimitState } from '@/auth/rate-limit.middleware'

const mockCreateAuth = vi.fn()
const mockFindTenantByIdOrSlug = vi.fn()
const mockCountAllUsers = vi.fn()
const mockWorkerEnv = {
  DB: {} as D1Database,
  CACHE: {} as KVNamespace,
  MEDIA: {} as R2Bucket,
  ASSETS: {
    fetch: vi.fn(),
  } as unknown as Fetcher,
  PUBLISH_SCHEDULER: {} as DurableObjectNamespace,
  WEBHOOK_QUEUE: {} as Queue,
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
}

mock.module('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

mock.module('@/auth/auth', () => ({
  createAuth: mockCreateAuth,
}))

mock.module('@/tenants/tenants.service', () => ({
  tenantsService: {
    findByIdOrSlug: mockFindTenantByIdOrSlug,
  },
}))

mock.module('@/users/users.repository', () => ({
  usersRepository: {
    countAll: mockCountAllUsers,
    findRoleById: vi.fn(async () => undefined),
    findFirstUserId: vi.fn(async () => undefined),
  },
}))

type AppInstance = {
  handle: (request: Request) => Promise<Response>
}

let appCache: AppInstance | null = null

async function importApp(): Promise<AppInstance> {
  if (!appCache) {
    const module = await import('@/main')
    appCache = module.default as AppInstance
  }
  return appCache
}

function buildMockAuth(sessionResult: unknown) {
  const handler = vi.fn((request: Request) => {
    void request
    return new Response('Not Found', { status: 404 })
  })
  const getSession = vi.fn(async () => sessionResult)

  mockCreateAuth.mockImplementation(() => ({
    handler,
    api: {
      getSession,
    },
  }))

  return { handler, getSession }
}

function buildHeaderAwareMockAuth(
  resolver: (requestHeaders: Headers) => unknown | Promise<unknown>
) {
  const handler = vi.fn((request: Request) => {
    void request
    return new Response('Not Found', { status: 404 })
  })
  const getSession = vi.fn(async ({ headers }: { headers: Headers }) => resolver(headers))

  mockCreateAuth.mockImplementation(() => ({
    handler,
    api: {
      getSession,
    },
  }))

  return { handler, getSession }
}

function mockUserCount(userCount: number) {
  mockCountAllUsers.mockResolvedValue(userCount)
}

function mockUserCountFailure() {
  mockCountAllUsers.mockRejectedValue(new Error('no such table: user'))
}

function mockTenantRole(tenantRole: string | null) {
  mockWorkerEnv.DB = {
    prepare: vi.fn((sql: string) => {
      if (sql.includes('FROM tenant_users')) {
        return {
          bind: vi.fn(() => ({
            first: vi.fn(async () => (tenantRole ? { role: tenantRole } : null)),
          })),
        }
      }
      return {
        first: vi.fn(async () => ({ id: null })),
      }
    }),
  } as unknown as D1Database
}

describe('Main API app (Elysia integration)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetRateLimitState()
    appCache = null
    buildMockAuth(null)
    mockUserCount(0)
    mockFindTenantByIdOrSlug.mockResolvedValue({
      success: false,
      error: { code: 'NOT_FOUND', message: 'not found' },
    })
  })

  afterAll(() => {
    mock.restore()
  })

  it('imports main app without route registration errors', async () => {
    await expect(importApp()).resolves.toBeDefined()
  })

  it('serves health endpoint via app.handle(Request)', async () => {
    const app = await importApp()
    const response = await app.handle(new Request('http://localhost/api/health'))

    expect(response.status).toBe(200)

    const body = (await response.json()) as {
      status: string
      timestamp: string
      subsystems: {
        database: string
        cache: string
        media: string
        assets: string
        scheduler: string
        webhooks: string
      }
    }

    expect(body.status).toBe('ok')
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false)
    expect(body.subsystems).toEqual({
      database: 'ok',
      cache: 'ok',
      media: 'ok',
      assets: 'ok',
      scheduler: 'ok',
      webhooks: 'ok',
    })
  })

  it('serves API root health endpoint with per-subsystem status', async () => {
    const app = await importApp()
    const response = await app.handle(new Request('http://localhost/api'))

    expect(response.status).toBe(200)

    const body = (await response.json()) as {
      status: string
      timestamp: string
      subsystems: Record<string, string>
    }

    expect(body.status).toBe('ok')
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false)
    expect(body.subsystems).toEqual({
      database: 'ok',
      cache: 'ok',
      media: 'ok',
      assets: 'ok',
      scheduler: 'ok',
      webhooks: 'ok',
    })
  })

  it('returns 401 for protected endpoint without session', async () => {
    const app = await importApp()
    const response = await app.handle(new Request('http://localhost/api/me'))

    expect(response.status).toBe(401)
  })

  it('returns user profile for protected endpoint with valid session', async () => {
    const app = await importApp()
    buildMockAuth({
      user: {
        id: 'user-123',
        name: 'Test User',
        email: 'test@example.com',
      },
      session: {
        id: 'session-123',
      },
    })

    const response = await app.handle(new Request('http://localhost/api/me'))

    expect(response.status).toBe(200)

    const body = await response.json()
    expect(body).toEqual({
      id: 'user-123',
      name: 'Test User',
      email: 'test@example.com',
    })
  })

  it('forwards mounted auth route with /api/auth prefix preserved', async () => {
    const app = await importApp()
    const { handler } = buildMockAuth(null)

    await app.handle(new Request('http://localhost/api/auth/sign-in?next=/admin'))

    expect(handler).toHaveBeenCalledTimes(1)

    const firstCall = handler.mock.calls[0]
    expect(firstCall).toBeDefined()
    if (!firstCall) {
      throw new Error('Expected auth handler call')
    }
    const forwardedRequest = firstCall[0]
    expect(forwardedRequest.url).toBe('http://localhost/api/auth/sign-in?next=/admin')
  })

  it('registers assets upload route exactly once', async () => {
    const app = await importApp()
    const routeSignatures = (
      (app as { router?: { history?: Array<{ method: string; path: string }> } }).router?.history ??
      []
    ).map((route) => `${route.method} ${route.path}`)
    const uploadRouteCount = routeSignatures.filter(
      (signature) => signature === 'POST /api/admin/assets/upload'
    ).length

    expect(uploadRouteCount).toBe(1)
  })

  it('supports tenant-scoped canonical paths without internal /api segment', async () => {
    const app = await importApp()

    const canonicalPathResponse = await app.handle(
      new Request('http://localhost/api/tenants/acme/admin/sync/stream')
    )
    const internalPathResponse = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/admin/sync/stream')
    )

    expect(canonicalPathResponse.status).toBe(internalPathResponse.status)
    expect(canonicalPathResponse.status).not.toBe(404)
  })

  it('returns onboarding-required bootstrap status when no users exist', async () => {
    const app = await importApp()
    mockUserCount(0)

    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      needsOnboarding: true,
      userCount: 0,
    })
  })

  it('returns onboarding-complete bootstrap status when at least one user exists', async () => {
    const app = await importApp()
    mockUserCount(3)

    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      needsOnboarding: false,
      userCount: 3,
    })
  })

  it('fails safe to onboarding-required when user table is unavailable', async () => {
    const app = await importApp()
    mockUserCountFailure()

    const response = await app.handle(new Request('http://localhost/api/bootstrap/status'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      needsOnboarding: true,
      userCount: 0,
    })
  })

  it('rejects forged role header on admin mutation without valid session', async () => {
    const app = await importApp()
    buildMockAuth(null)

    const response = await app.handle(
      new Request('http://localhost/api/admin/commands', {
        method: 'POST',
        headers: {
          'x-edge-role': 'admin',
          'x-edge-actor-id': 'forged-user',
          'x-csrf-token': 'token-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          type: 'entry.create',
          payload: {},
          actor: { userId: 'forged-user', source: 'admin' },
        }),
      })
    )

    expect([400, 401, 403, 422]).toContain(response.status)
  })

  it('allows tenant-scoped admin mutations when user has tenant editor role', async () => {
    const app = await importApp()
    mockTenantRole('editor')
    buildMockAuth({
      user: {
        id: 'tenant-user-1',
        name: 'Tenant User',
        email: 'tenant-user@example.com',
      },
      session: {
        id: 'session-tenant-user-1',
      },
    })

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/admin/commands', {
        method: 'POST',
        headers: {
          'x-csrf-token': 'token-1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          type: 'entry.create',
          payload: {},
          actor: { userId: 'tenant-user-1', source: 'admin' },
        }),
      })
    )

    expect(response.status).not.toBe(403)
  })

  it('returns cacheable tenant-specific CORS preflight response when origin matches tenant corsOrigin', async () => {
    const app = await importApp()
    mockFindTenantByIdOrSlug.mockResolvedValue({
      success: true,
      data: {
        id: 'tenant-1',
        slug: 'acme',
        name: 'Acme',
        status: 'active',
        localeCatalog: ['en'],
        targetUrl: 'https://upstream.example.com',
        corsOrigin: 'https://admin.acme.com',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    })

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/admin/entries', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://admin.acme.com',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type,x-csrf-token',
        },
      })
    )

    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('https://admin.acme.com')
    expect(response.headers.get('access-control-max-age')).toBe('86400')
    expect(response.headers.get('cache-control')).toContain('max-age=86400')
  })

  it('uses per-user rate-limit buckets for authenticated reads', async () => {
    const app = await importApp()
    buildHeaderAwareMockAuth((headers) => {
      const actorId = headers.get('x-test-user') ?? 'user-default'
      return {
        user: { id: actorId, name: 'Rate User', email: `${actorId}@example.com` },
        session: { id: `session-${actorId}` },
      }
    })

    for (let i = 0; i < 120; i++) {
      const userA = await app.handle(
        new Request('http://localhost/api/me', { headers: { 'x-test-user': 'user-a' } })
      )
      expect(userA.status).toBe(200)
    }

    // Must still pass for user-b if bucket key includes actor identity.
    const userB = await app.handle(
      new Request('http://localhost/api/me', { headers: { 'x-test-user': 'user-b' } })
    )
    expect(userB.status).toBe(200)
  })

  it('uses shared anonymous rate-limit bucket when no actor exists', async () => {
    const app = await importApp()
    buildMockAuth(null)

    let lastStatus = 200
    for (let i = 0; i < 121; i++) {
      const response = await app.handle(new Request('http://localhost/api/health'))
      lastStatus = response.status
    }

    expect(lastStatus).toBe(429)
  })
})
