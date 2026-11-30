import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockVersioningService = {
  listVersions: vi.fn(),
  getVersion: vi.fn(),
  diffVersions: vi.fn(),
  rollback: vi.fn(),
}

vi.mock('cloudflare:workers', () => ({
  env: {
    DB: {} as D1Database,
    CACHE: {} as KVNamespace,
    MEDIA: {} as R2Bucket,
  },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'user-1' } }
      },
    },
  }),
}))

vi.mock('../../versioning/versioning.service', () => ({
  versioningService: mockVersioningService,
}))

const { versioningController } = await import(
  `../../versioning/versioning.controller?bypass=${Date.now()}`
)

describe('versioningController', () => {
  const app = new Elysia().use(versioningController)
  // Version history/rollback are tenant-scoped: routes require tenant context.
  const makeTenantApp = (tenantId = 't1') =>
    new Elysia()
      .derive(() => ({
        tenant: {
          tenant: { id: tenantId, slug: 'acme', name: 'Acme', status: 'active' },
          resources: { mode: 'shared' as const },
        },
      }))
      .use(versioningController)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns entry version list + diff', async () => {
    mockVersioningService.listVersions.mockResolvedValue({
      success: true,
      data: {
        versions: [{ id: 'v2' }, { id: 'v1' }],
        total: 2,
        page: 1,
        perPage: 20,
        latestDiff: [{ field: 'title', before: 'Old', after: 'New', action: 'update' }],
      },
    })

    const response = await makeTenantApp('t2').handle(
      new Request('http://localhost/api/admin/entries/e1/versions')
    )
    const body = (await response.json()) as {
      success: boolean
      data: {
        versions: unknown[]
        latestDiff: unknown[]
      }
    }

    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.versions.length).toBeGreaterThan(0)
    expect(Array.isArray(body.data.latestDiff)).toBe(true)
    // Tenant id (not slug) must reach the service.
    expect(mockVersioningService.listVersions).toHaveBeenCalledWith(
      expect.anything(),
      'e1',
      expect.anything(),
      't2'
    )
  })

  it('rolls back an entry version', async () => {
    mockVersioningService.rollback.mockResolvedValue({
      success: true,
      data: {
        entry: { id: 'e1', version: 3 },
        newVersion: { id: 'v3', version: 3 },
      },
    })

    const response = await makeTenantApp().handle(
      new Request('http://localhost/api/admin/entries/e1/versions/v2/rollback', {
        method: 'POST',
      })
    )
    const body = (await response.json()) as {
      success: boolean
      data: {
        newVersion: { version: number }
      }
    }

    expect(response.status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.newVersion.version).toBe(3)
    expect(mockVersioningService.rollback).toHaveBeenCalledWith(
      expect.anything(),
      'e1',
      'v2',
      'user-1',
      't1',
      expect.objectContaining({
        // The cache context is what makes rollback invalidate the pre-rollback
        // snapshot. Without it `invalidateAfterRollback` takes its missing_kv_binding
        // skip path and stale content is served until TTL, silently.
        kv: expect.anything(),
        env: expect.objectContaining({ CACHE: expect.anything() }),
        deferredSource: expect.anything(),
      })
    )
  })

  it('returns 400 TENANT_REQUIRED without tenant context', async () => {
    const list = await app.handle(new Request('http://localhost/api/admin/entries/e1/versions'))
    expect(list.status).toBe(400)
    expect(((await list.json()) as { error: { code: string } }).error.code).toBe('TENANT_REQUIRED')

    const rollback = await app.handle(
      new Request('http://localhost/api/admin/entries/e1/versions/v2/rollback', {
        method: 'POST',
      })
    )
    expect(rollback.status).toBe(400)
    expect(((await rollback.json()) as { error: { code: string } }).error.code).toBe(
      'TENANT_REQUIRED'
    )

    expect(mockVersioningService.listVersions).not.toHaveBeenCalled()
    expect(mockVersioningService.rollback).not.toHaveBeenCalled()
  })
})
