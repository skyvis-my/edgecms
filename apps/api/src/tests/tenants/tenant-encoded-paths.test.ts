/**
 * Encoded-path tenant boundary pin.
 *
 * Tenant identity comes from the URL slug segment. Encoded slashes,
 * dot-segments, double-encoding, NUL bytes, backslashes, and case tricks
 * must never resolve one tenant's segment to another tenant (or to any
 * context at all): the only acceptable outcomes are the plain-segment
 * tenant, no tenant, or router/middleware 404. This suite drives RAW
 * requests through the real tenant middleware (the tenant-identity
 * layer). The API security guard short-circuits unauthenticated admin
 * paths before tenant derivation, which would make tenant assertions
 * vacuous; guard classification of encoded paths is covered by
 * api-security.prevalidation.test.ts.
 */
import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const workerEnv: Record<string, unknown> = { DB: {} }
;(globalThis as Record<string, unknown>).__authCorePluginEnv = workerEnv

mock.module('cloudflare:workers', () => ({
  env: (globalThis as Record<string, unknown>).__authCorePluginEnv,
}))

mock.module('@/database/db', () => ({
  createDb: () => ({}),
}))

const ACME = { id: 'tenant-acme', slug: 'acme', name: 'Acme', status: 'active' }
const GLOBEX = { id: 'tenant-globex', slug: 'globex', name: 'Globex', status: 'active' }

// Exact-match slug lookup, mirroring real SQL equality on the slug column.
// Implementation is (re)installed in beforeEach: clearAllMocks resets it.
const mockFindBySlug = vi.fn()
const mockFindTenantUser = vi.fn(async () => undefined)
const mockGetSession = vi.fn(async () => null)

mock.module('../../tenants/tenants.repository', () => ({
  tenantsRepository: {
    findBySlug: mockFindBySlug,
    findTenantUser: mockFindTenantUser,
  },
}))

mock.module('@/auth/auth', () => ({
  createAuth: () => ({ api: { getSession: mockGetSession } }),
  createAuthForEnv: () => ({ api: { getSession: mockGetSession } }),
}))

const { Elysia: MockElysia } = await import('elysia')

mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new MockElysia({ name: 'better-auth' }),
}))

const { tenantMiddleware } = await import('../../tenants/tenant.middleware')
const { resetIsolateTenantCache } = await import('../../tenants/tenant-cache')

function buildApp() {
  return new Elysia()
    .use(tenantMiddleware)
    .get('/api/tenants/:tenantSlug/admin/echo', ({ tenant }: { tenant?: { tenant?: { slug?: string } } }) => ({
      slug: tenant?.tenant?.slug ?? null,
    }))
}

async function probe(path: string): Promise<{ status: number; slug: string | null }> {
  const app = buildApp()
  const response = await app.handle(new Request(`http://localhost${path}`))
  const body = (await response.json().catch(() => null)) as { slug?: string | null } | null
  return { status: response.status, slug: body?.slug ?? null }
}

const TRICKS = [
  '/api/tenants/acme%2f..%2fglobex/admin/echo',
  '/api/tenants/%2e%2e%2fglobex/admin/echo',
  '/api/tenants/acme%252fglobex/admin/echo',
  '/api/tenants/acme%00/admin/echo',
  '/api/tenants/ACME/admin/echo',
  '/api/tenants/acme%5c..%5cglobex/admin/echo',
  '/api/tenants/acme%2Fadmin%2Fecho',
  '/api/tenants/%2e/acme/admin/echo',
  '/api/tenants/acme;/admin/echo',
] as const

describe('encoded tenant slug paths', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetIsolateTenantCache()
    mockFindBySlug.mockImplementation(async (_db: unknown, slug: string) => {
      if (slug === 'acme') return ACME
      if (slug === 'globex') return GLOBEX
      return undefined
    })
  })

  it('control: plain slug resolves its own tenant', async () => {
    const result = await probe('/api/tenants/acme/admin/echo')
    expect(result.status).toBe(200)
    expect(result.slug).toBe('acme')
  })

  it.each(TRICKS.map((path) => [path] as const))('never resolves another tenant: %s', async (path) => {
    const result = await probe(path)
    expect(result.slug).not.toBe('globex')
    // Acceptable outcomes only: own tenant, no tenant, or rejection.
    expect(result.slug === null || result.slug === 'acme' || result.status !== 200).toBe(true)
  })
})
