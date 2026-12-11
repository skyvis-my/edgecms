/**
 * r6-e-f-superadmin-email / HIGH — the email allowlist grant requires verification.
 *
 * `SUPER_ADMIN_EMAILS` grants `manage:all` globally, so the grant must be based on
 * an address the caller actually controls. Before this fix the flag was read from
 * nothing at all: `isSuperAdminEmail()` compared a bare session/claim email against
 * the allowlist, and `user.emailVerified` — present in the D1 schema and defaulted
 * to false — was never consulted anywhere in the API. Whoever registered an
 * allowlisted address first (never proving mailbox control) became global owner.
 *
 * Hypotheses pinned here, each against the real guard stack (api-security plugin →
 * CASL gate → tenant middleware → auth macro), not against a re-implementation:
 *
 * H1  An allowlisted but UNVERIFIED session email must not reach `manage:all`
 *     on the global admin surface.
 * H2  The same must hold for an allowlisted unverified email carried in a minted
 *     bearer token (the fast path), which is the more durable grant because it
 *     outlives the session.
 * H3  Absent verification evidence must fail CLOSED: a session user or a claim set
 *     that does not carry the flag at all grants nothing. A `?? true` default here
 *     would silently defeat the whole fix, so it is asserted explicitly.
 * H4  A verified allowlisted email STILL gets super-admin (the fix must not lock
 *     the owner out of their own CMS).
 * H5  The grant stays email-scoped: an unverified address that is NOT allowlisted
 *     is still refused, and a non-allowlisted verified user keeps only their role.
 */
import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const JWT_SECRET = 'test-jwt-secret-at-least-32-chars!!'
const OWNER_EMAIL = 'Root@Example.com'

const mockKvStore = new Map<string, string>()
const mockKv = {
  get: vi.fn(async (key: string) => mockKvStore.get(key) ?? null),
  put: vi.fn(async (key: string, value: string) => {
    mockKvStore.set(key, value)
  }),
  delete: vi.fn(async (key: string) => {
    mockKvStore.delete(key)
  }),
} as unknown as KVNamespace

const mockDb = {
  prepare: vi.fn(() => {
    throw new Error('unexpected D1 query in this harness')
  }),
} as unknown as D1Database

const mockEnv: {
  DB: D1Database
  CACHE: KVNamespace
  BETTER_AUTH_SECRET: string
  JWT_HS256_SECRET: string
  JWT_ISSUER?: string
  JWT_AUDIENCE?: string
  JWT_REQUIRED_FOR_ADMIN?: string
  SUPER_ADMIN_EMAILS?: string
  SUPER_ADMIN_DEV_MODE?: string
  ENVIRONMENT?: string
} = {
  DB: mockDb,
  CACHE: mockKv,
  BETTER_AUTH_SECRET: 'test-better-auth-secret-at-least-32',
  JWT_HS256_SECRET: JWT_SECRET,
  JWT_ISSUER: undefined,
  JWT_AUDIENCE: undefined,
  JWT_REQUIRED_FOR_ADMIN: undefined,
  SUPER_ADMIN_EMAILS: undefined,
  SUPER_ADMIN_DEV_MODE: undefined,
  ENVIRONMENT: 'production',
}

mock.module('cloudflare:workers', () => ({ env: mockEnv }))

const mockGetSession = vi.fn(async (): Promise<unknown> => null)
const mockCreateAuth = vi.fn((..._args: unknown[]) => ({
  handler: () => new Response('Not Found', { status: 404 }),
  api: { getSession: mockGetSession },
}))
mock.module('@/auth/auth', () => ({
  createAuth: (...args: unknown[]) => mockCreateAuth(...args),
  createAuthForEnv: (...args: unknown[]) => mockCreateAuth(...args),
}))

const mockTenantRow = {
  id: 'tenant-1',
  slug: 'acme',
  name: 'Acme',
  status: 'active',
  mediaUploadMaxBytes: 5 * 1024 * 1024,
  mediaUploadMaxDimension: 2048,
  mediaAllowedMimeTypes: ['image/png'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const tenantsRepositoryMock = {
  tenantsRepository: {
    findBySlug: vi.fn(async () => mockTenantRow),
    findTenantUser: vi.fn(async () => null),
    findMembershipRole: vi.fn(async () => null),
  },
}
mock.module('@/tenants/tenants.repository', () => tenantsRepositoryMock)
mock.module('../../tenants/tenants.repository', () => tenantsRepositoryMock)

mock.module('@/tenants/tenants.service', () => ({
  tenantsService: {
    findByIdOrSlug: vi.fn(async () => ({ success: true, data: mockTenantRow })),
  },
}))

const rbacServiceMock = {
  rbacService: { getEffectivePermissions: vi.fn(async () => ({ success: true, data: [] })) },
}
mock.module('@/auth/rbac.service', () => rbacServiceMock)
mock.module('../../auth/rbac.service', () => rbacServiceMock)

mock.module('@/database/db', () => ({ createDb: () => mockDb }))

const cacheBuster = Date.now()
const { createApiSecurityGuardPlugin } = await import(
  `../../auth/api-security.plugin?bypass=${cacheBuster}`
)
const { tenantMiddleware } = await import(`../../tenants/tenant.middleware?bypass=${cacheBuster}`)
const { betterAuthPlugin } = await import(`../../auth/auth.middleware?bypass=${cacheBuster}`)
const { createAccessToken } = await import(`../../auth/jwt?bypass=${cacheBuster}`)

/**
 * Global admin read (`read:GlobalAdminApi`) and tenant admin read
 * (`read:TenantAdminApi`) — neither is reachable by a `viewer` unless the
 * principal holds `manage:all`, which the email allowlist is supposed to mint.
 * GET is deliberate: a mutation on `/api/admin/` would be refused by the CSRF
 * gate first, which would mask the escalation instead of pinning it.
 */
function buildApp() {
  const security = createApiSecurityGuardPlugin({
    hstsHeader: null,
    resolveAllowedCorsOrigin: async () => null,
  })
  return new Elysia()
    .use(security)
    .use(tenantMiddleware)
    .use(betterAuthPlugin)
    .get('/api/admin/anything', { auth: true }, () => ({ success: true as const, reached: true }))
    .get('/api/tenants/:tenantSlug/api/admin/entries', { auth: true }, () => ({
      success: true as const,
      reached: true,
    }))
}

function getGlobalAdmin(token?: string) {
  return buildApp().handle(
    new Request('http://localhost/api/admin/anything', {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
  )
}

function getTenantAdmin(token: string) {
  return buildApp().handle(
    new Request('http://localhost/api/tenants/acme/api/admin/entries', {
      headers: { Authorization: `Bearer ${token}` },
    })
  )
}

/** Session-authenticated actor, resolved through the D1/session source of truth. */
function armSession(user: Record<string, unknown> | null) {
  mockGetSession.mockResolvedValue(user ? { user, session: { id: 's-1' } } : null)
}

async function assertDenied(response: Response) {
  expect([401, 403]).toContain(response.status)
  const body = (await response.json().catch(() => ({}))) as {
    success?: boolean
    reached?: boolean
    error?: { code?: string }
  }
  expect(body.reached).toBeUndefined()
  expect(body.success).not.toBe(true)
}

describe('email allowlist super-admin grant requires a verified email', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockKvStore.clear()
    mockEnv.SUPER_ADMIN_EMAILS = OWNER_EMAIL
    mockEnv.SUPER_ADMIN_DEV_MODE = undefined
    mockEnv.ENVIRONMENT = 'production'
    mockGetSession.mockResolvedValue(null)
  })

  it('H1 refuses manage:all to an allowlisted but unverified session email', async () => {
    armSession({
      id: 'u-1',
      name: 'Owner',
      email: OWNER_EMAIL,
      role: 'viewer',
      emailVerified: false,
    })

    const response = await getGlobalAdmin()

    await assertDenied(response)
  })

  it('H2 refuses manage:all to an allowlisted unverified email carried on a bearer token', async () => {
    const token = await createAccessToken(
      {
        sub: 'u-1',
        role: 'viewer',
        tid: 'tenant-1',
        tsl: 'acme',
        trl: 'viewer',
        email: OWNER_EMAIL,
        emailVerified: false,
      },
      JWT_SECRET
    )

    await assertDenied(await getGlobalAdmin(token))
    await assertDenied(await getTenantAdmin(token))
  })

  it('H3 fails closed when the session user carries no emailVerified evidence at all', async () => {
    armSession({ id: 'u-1', name: 'Owner', email: OWNER_EMAIL, role: 'viewer' })

    await assertDenied(await getGlobalAdmin())
  })

  it('H3b fails closed when a token carries no verification claim (absent ≠ verified)', async () => {
    const token = await createAccessToken(
      { sub: 'u-1', role: 'viewer', tid: 'tenant-1', tsl: 'acme', trl: 'viewer', email: OWNER_EMAIL },
      JWT_SECRET
    )

    await assertDenied(await getGlobalAdmin(token))
    await assertDenied(await getTenantAdmin(token))
  })

  it('H4 still grants super-admin to a verified allowlisted email on the session path', async () => {
    armSession({
      id: 'u-1',
      name: 'Owner',
      email: OWNER_EMAIL,
      role: 'viewer',
      emailVerified: true,
    })

    const response = await getGlobalAdmin()
    expect(response.status).toBe(200)
    expect(((await response.json()) as { reached?: boolean }).reached).toBe(true)
  })

  it('H4b still grants super-admin to a verified allowlisted email on the token fast path', async () => {
    const token = await createAccessToken(
      {
        sub: 'u-1',
        role: 'viewer',
        tid: 'tenant-1',
        tsl: 'acme',
        trl: 'viewer',
        email: OWNER_EMAIL,
        emailVerified: true,
      },
      JWT_SECRET
    )

    const global = await getGlobalAdmin(token)
    expect(global.status).toBe(200)

    const tenant = await getTenantAdmin(token)
    expect(tenant.status).toBe(200)
  })

  it('H5 keeps refusing non-allowlisted users even when verified', async () => {
    armSession({
      id: 'u-2',
      name: 'Someone',
      email: 'intruder@elsewhere.test',
      role: 'viewer',
      emailVerified: true,
    })
    await assertDenied(await getGlobalAdmin())

    const token = await createAccessToken(
      {
        sub: 'u-2',
        role: 'viewer',
        tid: 'tenant-1',
        tsl: 'acme',
        trl: 'viewer',
        email: 'intruder@elsewhere.test',
        emailVerified: true,
      },
      JWT_SECRET
    )
    await assertDenied(await getGlobalAdmin(token))
    await assertDenied(await getTenantAdmin(token))
  })
})
