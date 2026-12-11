import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const workerEnv: Record<string, unknown> = {}
;(globalThis as Record<string, unknown>).__authCorePluginEnv = workerEnv

vi.mock('cloudflare:workers', () => ({
  env: (globalThis as Record<string, unknown>).__authCorePluginEnv,
}))

const { createApiSecurityGuardPlugin } = await import('./api-security.plugin')
const { createSignedCsrfToken } = await import('./csrf.middleware')
const { __resetRateLimitState } = await import('./rate-limit.middleware')

const SECRET = 'plugin-test-secret-0123456789abcdef0123456789abcdef'

function buildApp() {
  return new Elysia()
    .use(
      createApiSecurityGuardPlugin({
        hstsHeader: null,
        resolveAllowedCorsOrigin: async () => null,
      })
    )
    .post('/api/sync/pull', () => ({ ok: true }))
    .get('/api/public/articles', () => ({ ok: true }))
}

function createCountingKV() {
  const state = new Map<string, string>()
  const calls = { get: 0, put: 0 }
  const kv = {
    get: async (key: string) => {
      calls.get += 1
      return state.get(key) ?? null
    },
    put: async (key: string, value: string) => {
      calls.put += 1
      state.set(key, value)
    },
  }
  return { kv, calls }
}

beforeEach(() => {
  __resetRateLimitState()
  workerEnv.BETTER_AUTH_SECRET = SECRET
  workerEnv.DB = {}
  workerEnv.CACHE = undefined
})

afterEach(() => {
  __resetRateLimitState()
})

describe('api-security plugin: CSRF on credentialed non-admin unsafe paths (regression)', () => {
  it('rejects a session-credentialed POST to a non-admin path without CSRF token', async () => {
    const app = buildApp()
    const response = await app.handle(
      new Request('http://localhost/api/sync/pull', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          cookie: 'better-auth.session_token=session-abc',
        },
        body: '{}',
      })
    )
    expect(response.status).toBe(403)
    const text = await response.text()
    expect(text).toContain('CSRF_REQUIRED')
  })

  it('accepts the same request with a valid double-submit CSRF token', async () => {
    const app = buildApp()
    const token = await createSignedCsrfToken(SECRET)
    const response = await app.handle(
      new Request('http://localhost/api/sync/pull', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `better-auth.session_token=session-abc; csrf_token=${token}`,
          'x-csrf-token': token,
          'content-length': '2',
        },
        body: '{}',
      })
    )
    expect(response.status).toBe(200)
  })

  it('does not require CSRF for anonymous unsafe requests to non-admin paths', async () => {
    const app = buildApp()
    const response = await app.handle(
      new Request('http://localhost/api/sync/pull', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '2' },
        body: '{}',
      })
    )
    expect(response.status).toBe(200)
  })
})

describe('api-security plugin: L1 rate-limit bucket for safe public GETs (regression)', () => {
  it('serves repeated public GETs from L1 while unsafe methods keep KV reads', async () => {
    const { kv, calls } = createCountingKV()
    workerEnv.CACHE = kv
    const app = buildApp()

    const first = await app.handle(new Request('http://localhost/api/public/articles'))
    const second = await app.handle(new Request('http://localhost/api/public/articles'))
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(calls.get).toBe(1) // second GET served from the short-TTL L1 bucket

    const unsafe = await app.handle(
      new Request('http://localhost/api/sync/pull', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '2' },
        body: '{}',
      })
    )
    expect(unsafe.status).toBe(200)
    expect(calls.get).toBe(2) // unsafe method still hits distributed KV
  })
})