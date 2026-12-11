import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia, t } from 'elysia'

const workerEnv: Record<string, unknown> = {}
;(globalThis as Record<string, unknown>).__authCorePluginEnv = workerEnv

vi.mock('cloudflare:workers', () => ({
  env: (globalThis as Record<string, unknown>).__authCorePluginEnv,
}))

const { createApiSecurityGuardPlugin } = await import('./api-security.plugin')
const { __resetRateLimitState } = await import('./rate-limit.middleware')
const { createTenantRateLimitResolver } = await import('../host/rate-limits')

const SECRET = 'prevalidation-test-secret-0123456789abcdef0123456789ab'

/**
 * Written against the literal in rate-limit.middleware.ts:12
 * (ADMIN_MUTATION_POLICY limit 60). A policy change has to be a deliberate
 * edit here, not a silent pass.
 */
const ADMIN_MUTATION_LIMIT = 60
/** DEFAULT_POLICY literal in rate-limit.middleware.ts:10. */
const DEFAULT_LIMIT = 120

function buildApp() {
  return new Elysia()
    .use(
      createApiSecurityGuardPlugin({
        hstsHeader: null,
        resolveAllowedCorsOrigin: async () => null,
      })
    )
    // Authorization-required surface: credentialed floods are pre-charged on
    // the anonymous caller bucket in onRequest (W4-01 fork port) before JWT
    // rejection / session resolution downstream.
    .post(
      '/api/admin/widgets',
      { body: t.Object({ name: t.String({ minLength: 1 }) }) },
      () => ({ ok: true })
    )
    // Actorless (no authorization requirement, no session path, no CSRF) and
    // schema'd: a body without `name` is rejected by Elysia's validate stage,
    // which runs before onBeforeHandle, so without the onRequest pre-charge
    // the limiter never sees these requests (W5-27 P3, MAIN parity).
    .post(
      '/api/sync/echo',
      { body: t.Object({ name: t.String({ minLength: 1 }) }) },
      () => ({ ok: true })
    )
}

async function sendOnce(
  app: ReturnType<typeof buildApp>,
  init: { body: string; headers?: Record<string, string> }
): Promise<number> {
  const res = await app.handle(
    new Request('http://localhost/api/admin/widgets', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(new TextEncoder().encode(init.body).byteLength), ...init.headers },
      body: init.body,
    })
  )
  return res.status
}

async function flood(
  app: ReturnType<typeof buildApp>,
  headers: Record<string, string>,
  count: number
): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < count; i++) {
    statuses.push(await sendOnce(app, { body: JSON.stringify({ name: 'charged' }), headers }))
  }
  return statuses
}

async function floodEcho(
  app: ReturnType<typeof buildApp>,
  body: string,
  count: number
): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < count; i++) {
    const res = await app.handle(
      new Request('http://localhost/api/sync/echo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(new TextEncoder().encode(body).byteLength),
        },
        body,
      })
    )
    statuses.push(res.status)
  }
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

describe('credentialed flood pre-charge (W4-01 fork port)', () => {
  it('charges a forged-cookie flood exactly once per request on admin paths', async () => {
    const app = buildApp()
    const statuses = await flood(
      app,
      { cookie: 'session=forged-cookie-token' },
      ADMIN_MUTATION_LIMIT + 10
    )

    // Session resolution finds no actor, so the onBeforeHandle caller charge
    // must skip the identical anonymous key — already paid in onRequest. A
    // double charge would throttle at half the limit.
    expect(statuses[ADMIN_MUTATION_LIMIT]).toBe(429)
    expect(statuses.filter((s) => s === 429).length).toBe(10)
  })

  it('charges a forged-bearer flood in onRequest before JWT rejection', async () => {
    workerEnv.JWT_HS256_SECRET = SECRET
    const app = buildApp()
    const statuses = await flood(
      app,
      { authorization: 'Bearer [REDACTED]' },
      ADMIN_MUTATION_LIMIT + 10
    )

    expect(statuses[0]).toBe(401)
    expect(statuses[ADMIN_MUTATION_LIMIT]).toBe(429)
    expect(statuses.filter((s) => s === 429).length).toBe(10)
  })
})

describe('actorless flood pre-charge (W5-27 P3, MAIN parity)', () => {
  it('charges validation-rejected bodies on actorless paths in onRequest', async () => {
    const app = buildApp()
    const statuses = await floodEcho(app, '{}', DEFAULT_LIMIT + 5)

    // Every malformed request must be charged: once the bucket is empty the
    // caller sees 429 instead of an endless supply of free 422s.
    expect(statuses[DEFAULT_LIMIT]).toBe(429)
    expect(statuses.filter((s) => s === 429).length).toBe(5)
  })

  it('does not double-charge actorless requests that reach the handler', async () => {
    const app = buildApp()
    const statuses = await floodEcho(app, JSON.stringify({ name: 'x' }), DEFAULT_LIMIT + 1)

    // Valid bodies reach the handler; the onBeforeHandle caller charge must
    // skip (preValidationCharged) or the bucket would drain at 2x and the
    // 429 would land at half the limit.
    expect(statuses[DEFAULT_LIMIT]).toBe(429)
    expect(statuses.filter((s) => s === 429).length).toBe(1)
  })
})

/**
 * T59 regression: the onRequest actorless pre-charge must consume the
 * RESOLVED tenant policy on the identical caller bucket. Charging the
 * default policy there (public_read limit 300) and then skipping the
 * onBeforeHandle caller consume (preValidationCharged) silently discarded
 * a stricter host caller limit — HS-07's limit:2 returned 200 on req 3+.
 */
function buildTenantApp() {
  return new Elysia()
    .use(
      createApiSecurityGuardPlugin({
        hstsHeader: null,
        resolveAllowedCorsOrigin: async () => null,
        resolveTenantRateLimit: createTenantRateLimitResolver(({ tenantSlug, category }) =>
          tenantSlug === 'acme' && category === 'public_read'
            ? {
                windowMs: 60_000,
                limit: 2,
                tenantLimit: 5,
                upgradeUrl: 'https://host.example/upgrade',
              }
            : undefined
        ),
      })
    )
    // Actorless tenant surface (safe-method public read) with a required
    // query param: missing `q` is rejected by Elysia's validate stage
    // before onBeforeHandle, so only the onRequest pre-charge sees it.
    .get(
      '/api/tenants/:tenantSlug/api/public/articles',
      { query: t.Object({ q: t.String() }) },
      () => ({ ok: true })
    )
}

const TENANT_CALLER_LIMIT = 2
const TENANT_TOTAL_LIMIT = 5

async function tenantGet(
  app: ReturnType<typeof buildTenantApp>,
  opts: { slug?: string; valid?: boolean; ip?: string }
): Promise<Response> {
  const slug = opts.slug ?? 'acme'
  const suffix = opts.valid === false ? '' : '?q=x'
  return app.handle(
    new Request(`http://localhost/api/tenants/${slug}/api/public/articles${suffix}`, {
      headers: { 'cf-connecting-ip': opts.ip ?? '203.0.113.1' },
    })
  )
}

async function denialBody(res: Response): Promise<{ scope: string; limit: number }> {
  const body = (await res.json()) as { error: { details: { scope: string; limit: number } } }
  return body.error.details
}

describe('actorless tenant pre-charge uses host policy (T59 Option C)', () => {
  it('charges validation-rejected tenant bodies against the host caller limit', async () => {
    const app = buildTenantApp()
    const first = await tenantGet(app, { valid: false })
    const second = await tenantGet(app, { valid: false })
    const blocked = await tenantGet(app, { valid: false })

    expect(first.status).toBe(422)
    expect(second.status).toBe(422)
    // Host limit is 2, not the default public_read 300: third flood is 429.
    expect(blocked.status).toBe(429)
    expect(await denialBody(blocked)).toMatchObject({ scope: 'caller', limit: TENANT_CALLER_LIMIT })
  })

  it('does not double-charge valid actorless tenant requests', async () => {
    const app = buildTenantApp()
    const statuses: number[] = []
    for (let i = 0; i < TENANT_CALLER_LIMIT + 1; i++) {
      statuses.push((await tenantGet(app, {})).status)
    }

    // Exactly one charge per valid request: 429 lands at index 2, not 1.
    expect(statuses).toEqual([200, 200, 429])
  })

  it('an exhausted caller does not drain the tenant pool for other callers', async () => {
    const app = buildTenantApp()
    const ip1 = '203.0.113.1'

    expect((await tenantGet(app, { ip: ip1 })).status).toBe(200)
    expect((await tenantGet(app, { ip: ip1 })).status).toBe(200)
    // Caller exhausted: retries are caller-denied and must not touch tenant.
    for (let i = 0; i < 3; i++) {
      const retry = await tenantGet(app, { ip: ip1 })
      expect(retry.status).toBe(429)
      expect((await denialBody(retry)).scope).toBe('caller')
    }
    // Tenant pool at 2/5: other callers still served until exactly 5/5.
    expect((await tenantGet(app, { ip: '203.0.113.2' })).status).toBe(200)
    expect((await tenantGet(app, { ip: '203.0.113.2' })).status).toBe(200)
    expect((await tenantGet(app, { ip: '203.0.113.3' })).status).toBe(200)
    const tenantBlocked = await tenantGet(app, { ip: '203.0.113.4' })
    expect(tenantBlocked.status).toBe(429)
    expect(await denialBody(tenantBlocked)).toMatchObject({
      scope: 'tenant',
      limit: TENANT_TOTAL_LIMIT,
    })
  })
})
