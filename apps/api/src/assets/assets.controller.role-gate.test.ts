import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
} from './file-policy'

const mockDb = {} as D1Database
const mockR2 = {
  get: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
} as unknown as R2Bucket

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: {} as KVNamespace, MEDIA: mockR2 },
}))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia(),
}))
// Prefer the REAL tenant-context when deps are installed so this mock never
// leaks a stubbed verifyTenantMembership into tenant.middleware suites.
vi.mock('@/tenants/tenant-context', async () => {
  try {
    // Non-literal specifier: tsc cannot resolve query-suffixed modules.
    const realModule = '../tenants/tenant-context.ts?real'
    return await import(realModule)
  } catch {
    return {
      hasTenantContext: (ctx: unknown) =>
        typeof ctx === 'object' &&
        ctx !== null &&
        'tenant' in ctx &&
        typeof (ctx as { tenant: unknown }).tenant === 'object' &&
        (ctx as { tenant: unknown }).tenant !== null &&
        'tenant' in ((ctx as { tenant: unknown }).tenant as object) &&
        'resources' in ((ctx as { tenant: unknown }).tenant as object),
      getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
      resolveTenantBindings: () => ({ db: mockDb, kv: {} as KVNamespace, r2: mockR2 }),
      resolveRequestMembershipRole: async () => undefined,
      verifyTenantMembership: vi.fn(async () => 'owner'),
    }
  }
})
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))
// tenant-cache is dependency-free (type-only imports): use the REAL module
// and seed memberships per-request instead of mocking (avoids cross-suite
// mock-registry leakage into tenant.middleware tests).
vi.mock('./assets.service', () => ({
  DEFAULT_ASSET_UPLOAD_MAX_BYTES: 5 * 1024 * 1024,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION: 2048,
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  normalizeAllowedAssetMimeTypes,
  assetsService: {
    upload: vi.fn(),
    list: vi.fn(),
    usage: vi.fn(),
    getById: vi.fn(),
    updateFilename: vi.fn(),
    softDelete: vi.fn(),
    deleteMany: vi.fn(),
    hardDelete: vi.fn(),
    gcSoftDeleted: vi.fn(),
  },
}))

import { assetsService } from './assets.service'
import { setCachedMembership } from '@/tenants/tenant-cache'

const { assetsController } = await import(`./assets.controller`)

const mockService = assetsService as unknown as {
  softDelete: ReturnType<typeof vi.fn>
  deleteMany: ReturnType<typeof vi.fn>
  hardDelete: ReturnType<typeof vi.fn>
  gcSoftDeleted: ReturnType<typeof vi.fn>
}

function makeApp(role?: string) {
  const app = new Elysia()
  if (role !== undefined) {
    app.derive(() => ({ user: { id: 'u1', email: 'user@example.com', role } }))
  }
  return app.use(assetsController)
}

function makeTenantApp(role?: string, tenantId = 't1') {
  const app = new Elysia().derive(() => ({
    tenant: {
      tenant: { id: tenantId, slug: 'acme', name: 'Acme', status: 'active' },
      resources: { mode: 'shared' as const },
    },
    ...(role !== undefined ? { user: { id: 'u1', email: 'user@example.com', role } } : {}),
  }))
  return app.use(assetsController)
}

const DESTRUCTIVE_REQUESTS: Array<[string, RequestInit]> = [
  ['/api/admin/assets/a1', { method: 'DELETE' }],
  [
    '/api/admin/assets/delete',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['a1'] }),
    },
  ],
  [
    '/api/admin/assets/gc',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ olderThanDays: 30 }),
    },
  ],
  ['/api/admin/assets/a1/permanent', { method: 'DELETE' }],
]

describe('assetsController destructive role gate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Sibling suites mock the same service module with fewer methods; ensure
    // the destructive-path mocks exist regardless of which mock won the cache.
    const service = assetsService as unknown as Record<string, ReturnType<typeof vi.fn>>
    for (const method of ['softDelete', 'deleteMany', 'hardDelete', 'gcSoftDeleted']) {
      if (typeof service[method] !== 'function') service[method] = vi.fn()
    }
    mockService.softDelete.mockResolvedValue({ deletedIds: ['a1'] })
    mockService.deleteMany.mockResolvedValue({ deletedIds: ['a1'] })
    mockService.hardDelete.mockResolvedValue({ deletedIds: ['a1'], r2Failures: [] })
    mockService.gcSoftDeleted.mockResolvedValue({ deletedIds: [], r2Failures: [] })
  })

  for (const role of ['viewer', 'member', '']) {
    it(`rejects destructive endpoints for role ${JSON.stringify(role)} with 403`, async () => {
      const app = makeTenantApp(role)
      for (const [path, init] of DESTRUCTIVE_REQUESTS) {
        const response = await app.handle(new Request(`http://localhost${path}`, init))
        expect(response.status).toBe(403)
        const body = (await response.json()) as { success: boolean; error?: { code?: string } }
        expect(body.success).toBe(false)
        expect(body.error?.code).toBe('FORBIDDEN')
      }
      expect(mockService.softDelete).not.toHaveBeenCalled()
      expect(mockService.deleteMany).not.toHaveBeenCalled()
      expect(mockService.hardDelete).not.toHaveBeenCalled()
      expect(mockService.gcSoftDeleted).not.toHaveBeenCalled()
    })
  }

  for (const role of ['editor', 'admin', 'super_admin']) {
    it(`allows destructive endpoints for role ${role}`, async () => {
      const app = makeTenantApp(role)
      for (const [path, init] of DESTRUCTIVE_REQUESTS) {
        const response = await app.handle(new Request(`http://localhost${path}`, init))
        expect(response.status).toBe(200)
      }
    })
  }

  it('allows tenant owner/editor/admin membership roles cached by tenant middleware', async () => {
    for (const tenantRole of ['owner', 'admin', 'editor']) {
      const app = makeTenantApp('viewer')
      const request = new Request('http://localhost/api/admin/assets/a1', { method: 'DELETE' })
      setCachedMembership(request, 'u1', 't1', Promise.resolve(tenantRole))
      const response = await app.handle(request)
      expect(response.status).toBe(200)
    }
    const app = makeTenantApp('viewer')
    const request = new Request('http://localhost/api/admin/assets/a1', { method: 'DELETE' })
    setCachedMembership(request, 'u1', 't1', Promise.resolve('member'))
    const denied = await app.handle(request)
    expect(denied.status).toBe(403)
  })

  it('does not gate non-destructive reads', async () => {
    const app = makeTenantApp('viewer')
    const response = await app.handle(new Request('http://localhost/api/admin/assets/config'))
    expect(response.status).toBe(200)
  })

  // The route used to fall through to the service when it could not resolve a
  // principal, which is what made mounting it without api-security dangerous.
  // "Works standalone" therefore means "denies standalone", not "succeeds".
  it('denies instead of falling through when the auth plugin is absent', async () => {
    const app = makeApp()
    const response = await app.handle(
      new Request('http://localhost/api/admin/assets/a1', { method: 'DELETE' })
    )
    expect(response.status).toBe(403)
  })
})