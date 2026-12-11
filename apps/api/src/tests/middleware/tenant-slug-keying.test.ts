import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'
import type { TenantContext } from '@/tenants/tenant-context'

/**
 * Regression: a tenant slug taken straight from the path was (a) used as the
 * rate-limit bucket scope (api-security.plugin.ts:174 -> :255 and
 * rate-limit.middleware.ts getRateLimitKey tenantScope) and (b) passed to a D1
 * `findBySlug` (tenant.middleware.ts:61), while the not-found and not-active
 * branches differed (tenant.middleware.ts:68-72 vs :76-83).
 *
 * So `GET /api/tenants/<guess>/api/public/posts` minted a fresh bucket per
 * guess AND answered "exists" vs "does not exist".
 *
 * The grammar under test is the writer's own: shared/schemas/common.ts:34
 * `slug` (also enforced at tenants.service.ts:72-74), not a new regex.
 */
const mockEnv: { DB: Record<string, never>; SUPER_ADMIN_EMAILS?: string } = {
  DB: {},
  SUPER_ADMIN_EMAILS: undefined,
}

mock.module('cloudflare:workers', () => ({ env: mockEnv }))
mock.module('@/database/db', () => ({ createDb: () => ({}) }))

const mockFindBySlug = vi.fn()
const mockFindTenantUser = vi.fn()
mock.module('@/tenants/tenants.repository', () => ({
  tenantsRepository: {
    findBySlug: mockFindBySlug,
    findTenantUser: mockFindTenantUser,
  },
}))

const mockGetSession = vi.fn()
mock.module('@/auth/auth', () => ({
  createAuth: () => ({ api: { getSession: mockGetSession } }),
  createAuthForEnv: () => ({ api: { getSession: mockGetSession } }),
}))

const { Elysia: MockElysia } = await import('elysia')
mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new MockElysia({ name: 'better-auth' }),
}))

const { extractTenantSlug } = await import(`@/tenants/tenant-path?bypass=${Date.now()}`)
const { tenantMiddleware } = await import(`@/tenants/tenant.middleware?bypass=${Date.now()}`)
const { __resetRateLimitState, getRateLimitKey } = await import(
  `@/auth/rate-limit.middleware?bypass=${Date.now()}`
)

function app() {
  return new Elysia()
    .use(tenantMiddleware)
    .get('/test/:tenantSlug', ({ tenant }: { tenant?: TenantContext }) => ({ tenant }))
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetRateLimitState()
})

describe('tenant slug grammar gates bucket keying (D3a)', () => {
  it('rejects slugs the writer could never produce', () => {
    expect(extractTenantSlug('/api/tenants/Bad_Slug/api/public/posts')).toBeUndefined()
    expect(extractTenantSlug('/api/tenants/-leading/api/public/posts')).toBeUndefined()
    expect(extractTenantSlug('/api/tenants/trailing-/api/public/posts')).toBeUndefined()
    expect(extractTenantSlug('/api/tenants/Acme/api/admin/entries')).toBeUndefined()
    expect(extractTenantSlug('/api/tenants/acme--corp/api/public/posts')).toBeUndefined()
  })

  it('still accepts slugs the writer can create', () => {
    expect(extractTenantSlug('/api/tenants/acme/api/public/posts')).toBe('acme')
    expect(extractTenantSlug('/api/tenants/acme-corp/api/public/posts')).toBe('acme-corp')
    expect(extractTenantSlug('/api/tenants/t1/api/admin/entries')).toBe('t1')
  })

  it('does not allocate a per-slug bucket for rejected slugs', () => {
    const pathname = '/api/tenants/Bad_Slug/api/public/posts'
    const probeKey = getRateLimitKey(
      pathname,
      'GET',
      undefined,
      extractTenantSlug(pathname),
      '203.0.113.1'
    )
    const otherProbe = getRateLimitKey(
      '/api/tenants/Another_Bad/api/public/posts',
      'GET',
      undefined,
      extractTenantSlug('/api/tenants/Another_Bad/api/public/posts'),
      '203.0.113.1'
    )

    expect(probeKey).toBe(otherProbe)
    expect(probeKey.startsWith('global:')).toBe(true)
    // A valid slug must still get its own scope, or tenancy limits collapse.
    expect(
      getRateLimitKey('/api/tenants/acme/api/public/posts', 'GET', undefined, extractTenantSlug('/api/tenants/acme/api/public/posts'), '203.0.113.1')
    ).not.toBe(probeKey)
  })
})

describe('tenant middleware rejects unvalidated slugs without an oracle (D3b)', () => {
  it('answers an invalid slug byte-identically to an unknown one and skips D1', async () => {
    mockFindBySlug.mockResolvedValue(undefined)

    const unknownResponse = await app().handle(new Request('http://localhost/test/nosuchtenant'))
    const unknownBody = await unknownResponse.clone().json()
    vi.clearAllMocks()
    mockFindBySlug.mockResolvedValue(undefined)

    const invalidResponse = await app().handle(new Request('http://localhost/test/Bad_Slug'))
    const invalidBody = await invalidResponse.clone().json()

    expect(invalidResponse.status).toBe(unknownResponse.status)
    expect(invalidBody).toEqual(unknownBody)
    // A malformed slug can never name a tenant: no D1 read, so no allocation
    // and no per-slug cache entry either.
    expect(mockFindBySlug).not.toHaveBeenCalledWith({}, 'Bad_Slug')
  })

  it('does not reflect the requested slug in the error body', async () => {
    mockFindBySlug.mockResolvedValue(undefined)

    const response = await app().handle(new Request('http://localhost/test/ghost-tenant'))
    const body = (await response.json()) as { error?: { message?: string } }

    expect(response.status).toBe(404)
    expect(JSON.stringify(body)).not.toContain('ghost-tenant')
  })

  it('still serves an active tenant and still 404s a well-formed unknown one', async () => {
    mockFindBySlug.mockResolvedValue({
      id: 'tenant-123',
      slug: 'acme',
      name: 'Acme Corp',
      status: 'active',
      mediaUploadMaxBytes: 1024,
      mediaUploadMaxDimension: 512,
      mediaAllowedMimeTypes: [],
    })
    const ok = await app().handle(new Request('http://localhost/test/acme'))
    expect(ok.status).toBe(200)
    const payload = (await ok.json()) as { tenant?: TenantContext }
    expect(payload.tenant?.tenant.slug).toBe('acme')

    vi.clearAllMocks()
    mockFindBySlug.mockResolvedValue(undefined)
    const missing = await app().handle(new Request('http://localhost/test/nosuchtenant'))
    expect(missing.status).toBe(404)
    expect(mockFindBySlug).toHaveBeenCalledWith({}, 'nosuchtenant')
  })
})
