import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {} as D1Database
const mockKv = { __tenantScoped: true } as unknown as KVNamespace
const mockCollectionsService = {
  findAll: vi.fn(),
  findByIdOrSlug: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  deleteById: vi.fn(),
}

// `kv` here is the tenant-resolved binding from `withTenantBindings`; the
// destroy path must receive that one and not re-read the raw worker binding.
vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: mockKv, MEDIA: {} as R2Bucket },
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

vi.mock('../../collections/collections.service', () => ({
  collectionsService: mockCollectionsService,
}))

const { collectionsController } = await import(
  `../../collections/collections.controller?bypass=${Date.now()}`
)

describe('collectionsController delete route hands the cache layer to the service', () => {
  const app = new Elysia()
    .derive(() => ({
      tenant: {
        tenant: { id: 't1', slug: 'acme', name: 'Acme', status: 'active' },
        resources: { mode: 'shared' as const },
      },
    }))
    .use(collectionsController)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('passes kv and workerEnv so the snapshot family can be invalidated', async () => {
    mockCollectionsService.deleteById.mockResolvedValue({ success: true, data: { id: 'c1' } })

    const response = await app.handle(
      new Request('http://localhost/api/admin/collections/c1', { method: 'DELETE' })
    )

    expect(response.status).toBe(200)
    expect(mockCollectionsService.deleteById).toHaveBeenCalledWith(
      expect.anything(),
      'c1',
      't1',
      expect.objectContaining({ kv: mockKv, env: expect.objectContaining({ DB: mockDb }) })
    )
  })
})
