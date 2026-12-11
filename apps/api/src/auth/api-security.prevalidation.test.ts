import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia, t } from 'elysia'

const workerEnv: Record<string, unknown> = {}
;(globalThis as Record<string, unknown>).__authCorePluginEnv = workerEnv

vi.mock('cloudflare:workers', () => ({
  env: (globalThis as Record<string, unknown>).__authCorePluginEnv,
}))

const { createApiSecurityGuardPlugin } = await import('./api-security.plugin')
const { __resetRateLimitState } = await import('./rate-limit.middleware')

const SECRET = 'prevalidation-test-secret-0123456789abcdef0123456789ab'

/**
 * Written against the literals in rate-limit.middleware.ts:43-45
 * (DEFAULT_POLICY limit 120, ADMIN_MUTATION_POLICY limit 60). A policy change
 * has to be a deliberate edit here, not a silent pass.
 */
const ADMIN_MUTATION_LIMIT = 60
const DEFAULT_LIMIT = 120

function buildApp() {
  return new Elysia()
    .use(
      createApiSecurityGuardPlugin({
        hstsHeader: null,
        resolveAllowedCorsOrigin: async () => null,
      })
    )
    // Actorless (no authorization requirement, no session path, no CSRF) and
    // schema'd: a body without `name` is rejected by Elysia's validate stage,
    // which runs before onBeforeHandle, so the limiter never sees the request.
    .post(
      '/api/sync/echo',
      { body: t.Object({ name: t.String({ minLength: 1 }) }) },
      () => ({ ok: true })
    )
    // Actorless, unsafe, no schema → DEFAULT_POLICY.
    .post('/api/sync/pull', () => ({ ok: true }))
    // Authorization-required surface: the JWT branch rejects inside
    // onBeforeHandle, above the limiter.
    .post(
      '/api/admin/widgets',
      { body: t.Object({ name: t.String({ minLength: 1 }) }) },
      () => ({ ok: true })
    )
}

async function sendOnce(
  app: ReturnType<typeof buildApp>,
  path: string,
  init: { body: string; contentType?: string; headers?: Record<string, string> }
): Promise<number> {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': init.contentType ?? 'application/json',
        'content-length': String(new TextEncoder().encode(init.body).byteLength),
        ...init.headers,
      },
      body: init.body,
    })
  )
  return res.status
}

async function flood(
  app: ReturnType<typeof buildApp>,
  path: string,
  init: { body: string; contentType?: string; headers?: Record<string, string> },
  count: number
): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < count; i++) statuses.push(await sendOnce(app, path, init))
  return statuses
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

describe('rate-limit accounting before the first cheap rejection (round 5)', () => {
  it('charges a stream of bodies that fail route validation', async () => {
    const app = buildApp()
    const statuses = await flood(app, '/api/sync/echo', { body: '{}' }, DEFAULT_LIMIT + 5)

    // Every request must be charged: once the bucket is empty the caller sees
    // 429 instead of an endless supply of free 422s.
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
    expect(statuses[DEFAULT_LIMIT]).toBe(429)
  })

  it('charges a stream of requests rejected on content type', async () => {
    const app = buildApp()
    const statuses = await flood(
      app,
      '/api/sync/pull',
      { body: 'not-json', contentType: 'text/plain' },
      DEFAULT_LIMIT + 5
    )

    // The 415 gate lives in onRequest itself; the charge has to precede it or a
    // single cheap header becomes an unthrottable request.
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
  })

  it('charges a stream of requests whose bearer token fails validation', async () => {
    const app = buildApp()
    const statuses = await flood(
      app,
      '/api/admin/widgets',
      { body: JSON.stringify({ name: 'charged' }), headers: { authorization: 'Bearer nope' } },
      ADMIN_MUTATION_LIMIT + 5
    )

    // Credentialed admin-path requests are pre-charged on the anonymous
    // bucket in onRequest (W4-01) and the JWT branch skips its duplicate
    // charge: a forged token is a request that used to cost nothing.
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
  })

  it('charges exactly one token per pre-validated request that reaches a handler', async () => {
    const app = buildApp()
    const statuses = await flood(app, '/api/sync/pull', { body: '{}' }, DEFAULT_LIMIT + 2)

    const firstThrottle = statuses.findIndex((s) => s === 429)
    // Charging in onRequest and again in onBeforeHandle would halve the
    // effective limit and lock honest clients out early.
    expect(firstThrottle).toBe(DEFAULT_LIMIT)
  })

  it('pre-charges credentialed admin requests in onRequest: forged bearer verify stops once the bucket is empty (W4-01)', async () => {
    workerEnv.JWT_HS256_SECRET = SECRET
    const app = buildApp()
    // Count HMAC verifications: vi.spyOn does not intercept SubtleCrypto in
    // this runtime, so wrap the method directly and restore afterwards.
    const subtle = globalThis.crypto.subtle as SubtleCrypto
    const originalVerify = subtle.verify.bind(subtle) as SubtleCrypto['verify']
    let verifyCalls = 0
    subtle.verify = (async (...args: Parameters<SubtleCrypto['verify']>) => {
      verifyCalls += 1
      return originalVerify(...args)
    }) as SubtleCrypto['verify']
    // Well-formed but wrongly signed: reaches HMAC verification on every
    // request the pre-auth flood gate lets through.
    const forged = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmb3JnZWQifQ.${'A'.repeat(43)}`
    let statuses: number[]
    try {
      statuses = await flood(
        app,
        '/api/admin/widgets',
        { body: JSON.stringify({ name: 'charged' }), headers: { authorization: `Bearer ${forged}` } },
        ADMIN_MUTATION_LIMIT + 10
      )
    } finally {
      subtle.verify = originalVerify
    }

    // Exactly one anonymous charge per request: throttle lands at the full
    // limit, and past exhaustion onRequest 429s before JWT verification runs.
    expect(statuses[ADMIN_MUTATION_LIMIT]).toBe(429)
    expect(verifyCalls).toBeGreaterThan(0)
    expect(verifyCalls).toBeLessThanOrEqual(ADMIN_MUTATION_LIMIT)
  })

  it('charges a forged-cookie flood exactly once per request on admin paths (W4-01)', async () => {
    const app = buildApp()
    const statuses = await flood(
      app,
      '/api/admin/widgets',
      {
        body: JSON.stringify({ name: 'charged' }),
        headers: { cookie: 'session=forged-cookie-token' },
      },
      ADMIN_MUTATION_LIMIT + 10
    )

    // Session resolution finds no actor, so the onBeforeHandle charge must
    // skip the identical anonymous key — a double charge would throttle at
    // half the limit.
    expect(statuses[ADMIN_MUTATION_LIMIT]).toBe(429)
    expect(statuses.filter((s) => s === 429).length).toBe(10)
  })
})
