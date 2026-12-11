import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'

const mockCountAll = vi.fn(async () => 3)
const mockHasAnyUser = vi.fn(async () => true)

let mockSession: {
  user: { id: string; name: string; email: string; role?: string; emailVerified?: boolean }
  session: { id: string }
} | null = null

const mockWorkerEnv = {
  DB: {
    prepare: vi.fn(() => ({
      bind: vi.fn().mockReturnThis(),
      first: vi.fn(async () => ({ ok: 1 })),
      all: vi.fn(async () => ({ results: [] })),
      run: vi.fn(async () => ({ success: true })),
    })),
  } as unknown as D1Database,
  CACHE: {
    get: vi.fn(async () => null),
    put: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  } as unknown as KVNamespace,
  MEDIA: { head: vi.fn(async () => null) } as unknown as R2Bucket,
  ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
  PUBLISH_SCHEDULER: { idFromName: vi.fn() } as unknown as DurableObjectNamespace,
  WEBHOOK_QUEUE: {} as Queue,
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
}

mock.module('cloudflare:workers', () => ({ env: mockWorkerEnv }))

mock.module('@/auth/auth', () => ({
  createAuth: vi.fn(() => ({
    handler: vi.fn(() => new Response('Not Found', { status: 404 })),
    api: {
      getSession: vi.fn(async () => mockSession),
    },
  })),
  createAuthForEnv: vi.fn(() => ({
    handler: vi.fn(() => new Response('Not Found', { status: 404 })),
    api: {
      getSession: vi.fn(async () => mockSession),
    },
  })),
}))

mock.module('@/users/users.repository', () => ({
  usersRepository: { countAll: mockCountAll, hasAnyUser: mockHasAnyUser },
}))

const { createApp } = await import('./app')

const AUTH_HEADERS = { Cookie: 'better-auth.session_token=test-session' }

function setSession(role?: string, emailVerified = true) {
  mockSession = {
    user: {
      id: 'u1',
      name: 'Test User',
      email: 'user@example.com',
      emailVerified,
      role,
    },
    session: { id: 'sess1' },
  }
}

describe('GET /api/admin/metrics', () => {
  beforeEach(() => {
    mockSession = null
    vi.clearAllMocks()
    mockCountAll.mockResolvedValue(3)
    mockHasAnyUser.mockResolvedValue(true)
  })

  it('requires authentication', async () => {
    const app = createApp()
    const res = await app.handle(new Request('http://localhost/api/admin/metrics'))
    expect(res.status).toBe(401)
  })

  it('rejects non-admin roles with 403', async () => {
    setSession('viewer')
    const app = createApp()
    const res = await app.handle(
      new Request('http://localhost/api/admin/metrics', { headers: AUTH_HEADERS })
    )
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('FORBIDDEN')
  })

  it('serves Prometheus text for admin role', async () => {
    setSession('admin')
    const app = createApp()
    // Generate at least one counter sample.
    await app.handle(new Request('http://localhost/api/health/live'))
    const res = await app.handle(
      new Request('http://localhost/api/admin/metrics', { headers: AUTH_HEADERS })
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    const text = await res.text()
    expect(text).toContain('# TYPE http_requests_total counter')
    expect(text).toContain('http_requests_total{')
  })

  // r6-e-f-superadmin-email: the allowlist grants manage:all globally, so the
  // address has to be proven. setSession() now carries emailVerified; the extra
  // case pins that dropping the proof drops the grant.
  it('refuses Prometheus text for an unverified configured super-admin email', async () => {
    ;(mockWorkerEnv as Record<string, unknown>).SUPER_ADMIN_EMAILS = 'user@example.com'
    setSession('viewer', false)
    const app = createApp()
    const res = await app.handle(
      new Request('http://localhost/api/admin/metrics', { headers: AUTH_HEADERS })
    )
    ;(mockWorkerEnv as Record<string, unknown>).SUPER_ADMIN_EMAILS = undefined
    expect(res.status).toBe(403)
  })

  it('serves Prometheus text for verified configured super-admin email', async () => {
    ;(mockWorkerEnv as Record<string, unknown>).SUPER_ADMIN_EMAILS = 'user@example.com'
    setSession('viewer', true)
    const app = createApp()
    const res = await app.handle(
      new Request('http://localhost/api/admin/metrics', { headers: AUTH_HEADERS })
    )
    ;(mockWorkerEnv as Record<string, unknown>).SUPER_ADMIN_EMAILS = undefined
    expect(res.status).toBe(200)
  })
})

describe('health endpoint information exposure', () => {
  beforeEach(() => {
    mockSession = null
  })

  it('anonymous /api/health omits version and probe details', async () => {
    const app = createApp()
    const res = await app.handle(new Request('http://localhost/api/health'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.version).toBeUndefined()
    const subsystems = body.subsystems as Record<string, Record<string, unknown>>
    for (const subsystem of Object.values(subsystems)) {
      expect(Object.keys(subsystem)).toEqual(['status'])
    }
  })

  it('authenticated /api/health includes deep details', async () => {
    setSession('admin')
    const app = createApp()
    const res = await app.handle(
      new Request('http://localhost/api/health', { headers: AUTH_HEADERS })
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(typeof body.version).toBe('string')
    const subsystems = body.subsystems as Record<string, Record<string, unknown>>
    expect(typeof subsystems.database?.latencyMs).toBe('number')
  })

  it('anonymous /api root omits version', async () => {
    const app = createApp()
    const res = await app.handle(new Request('http://localhost/api'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.version).toBeUndefined()
  })

  it('/api/health/live stays public and minimal', async () => {
    const app = createApp()
    const res = await app.handle(new Request('http://localhost/api/health/live'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok' })
  })
})

describe('GET /api/bootstrap/status userCount gating', () => {
  beforeEach(() => {
    mockSession = null
    mockCountAll.mockResolvedValue(3)
  })

  it('anonymous callers get needsOnboarding only', async () => {
    const app = createApp()
    const res = await app.handle(new Request('http://localhost/api/bootstrap/status'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toEqual({ needsOnboarding: false })
  })

  it('authenticated callers still receive userCount', async () => {
    setSession('admin')
    const app = createApp()
    const res = await app.handle(
      new Request('http://localhost/api/bootstrap/status', { headers: AUTH_HEADERS })
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ needsOnboarding: false, userCount: 3 })
  })
})

describe('onError sanitization and request ID threading', () => {
  function appWithThrowRoutes() {
    const app = createApp()
    app.get('/api/__test/throw400', ({ set }: { set: { status?: number | string } }) => {
      set.status = 400
      throw new Error('leaky-internal-detail: sql syntax near secret_table')
    })
    app.get('/api/__test/throw500', () => {
      throw new Error('internal stack detail')
    })
    return app
  }

  it('sanitizes 4xx messages to a generic per-status message', async () => {
    const app = appWithThrowRoutes()
    const res = await app.handle(new Request('http://localhost/api/__test/throw400'))
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('BAD_REQUEST')
    expect(body.error.message).toBe('Bad request')
    expect(JSON.stringify(body)).not.toContain('leaky-internal-detail')
  })

  it('keeps 5xx messages suppressed', async () => {
    const app = appWithThrowRoutes()
    const res = await app.handle(new Request('http://localhost/api/__test/throw500'))
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: { message: string } }
    expect(body.error.message).toBe('Internal server error')
  })

  it('logs the same requestId the client sees, with structured error details', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = appWithThrowRoutes()
    const res = await app.handle(new Request('http://localhost/api/__test/throw500'))
    const headerId = res.headers.get('x-request-id')
    expect(headerId).toBeTruthy()

    const entries = spy.mock.calls.map(
      (call) => JSON.parse(call[0] as string) as Record<string, unknown>
    )
    spy.mockRestore()

    // The app-level onError log carries the structured error object.
    const appLog = entries.find(
      (entry) => entry.message === 'request_failed' && typeof entry.error === 'object'
    )
    expect(appLog).toBeDefined()
    expect(appLog?.requestId).toBe(headerId)
    const errorField = appLog?.error as { message: string; stack?: string }
    expect(errorField.message).toBe('internal stack detail')
    expect(typeof errorField.stack).toBe('string')

    // Every request_failed log for this request agrees on the ID.
    for (const entry of entries.filter((e) => e.message === 'request_failed')) {
      expect(entry.requestId).toBe(headerId)
    }
  })
})