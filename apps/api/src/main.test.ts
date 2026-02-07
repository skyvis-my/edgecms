import { beforeEach, describe, expect, it, vi } from 'bun:test'

const mockCreateAuth = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: {
    DB: {} as D1Database,
    CACHE: {} as KVNamespace,
    MEDIA: {} as R2Bucket,
    ASSETS: {
      fetch: vi.fn(),
    } as unknown as Fetcher,
    PUBLISH_SCHEDULER: {} as DurableObjectNamespace,
    WEBHOOK_QUEUE: {} as Queue,
    BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
  },
}))

vi.mock('@/auth/auth', () => ({
  createAuth: mockCreateAuth,
}))

let appCache: Awaited<ReturnType<typeof importApp>> | null = null

async function importApp() {
  if (!appCache) {
    const module = await import('@/main')
    appCache = module.default
  }
  return appCache
}

function buildMockAuth(sessionResult: unknown) {
  const handler = vi.fn(() => new Response('Not Found', { status: 404 }))
  const getSession = vi.fn(async () => sessionResult)

  mockCreateAuth.mockImplementation(() => ({
    handler,
    api: {
      getSession,
    },
  }))

  return { handler, getSession }
}

describe('Main API app (Elysia integration)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    buildMockAuth(null)
  })

  it('serves health endpoint via app.handle(Request)', async () => {
    const app = await importApp()
    const response = await app.handle(new Request('http://localhost/api/health'))

    expect(response.status).toBe(200)

    const body = (await response.json()) as {
      status: string
      timestamp: string
    }

    expect(body.status).toBe('ok')
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false)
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

    const forwardedRequest = handler.mock.calls[0][0] as Request
    expect(forwardedRequest.url).toBe('http://localhost/api/auth/sign-in?next=/admin')
  })
})
