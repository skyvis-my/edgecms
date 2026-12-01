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

// `kv` here is the tenant-resolved binding from `withTenantBindings`; the churn
// invalidation must receive that one and not re-read the raw worker binding.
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
  })
}))

vi.mock('../../collections/collections.service', () => ({
  collectionsService: mockCollectionsService,
}))

const { collectionsController } = await import(
  `../../collections/collections.controller?bypass=${Date.now()}`
)

describe('collectionsController update route hands the cache layer to the service', () => {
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
    mockCollectionsService.update.mockResolvedValue({ success: true, data: { id: 'c1' } })
  })

  it('passes kv and workerEnv so the snapshot counters can be bumped', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/admin/collections/c1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      })
    )

    expect(response.status).toBe(200)
    expect(mockCollectionsService.update).toHaveBeenCalledWith(
      expect.anything(),
      'c1',
      expect.objectContaining({ name: 'Renamed' }),
      't1',
      expect.objectContaining({ kv: mockKv, env: expect.objectContaining({ DB: mockDb }) })
    )
  })

  it('strips a slug the typed contract does not declare', async () => {
    // Verified behavior, not assumed: the PUT `t.Object` body schema drops unknown
    // keys, so `collectionsService.update` never receives a slug and the spread
    // into the D1 write cannot move one. This is the guard for the opposite
    // direction — if the route ever starts passing `slug` through, this fails and
    // the unvalidated-rename/uniqueness exposure becomes live. (The service still
    // purges both slug tag forms defensively; see the update-invalidation tests.)
    await app.handle(
      new Request('http://localhost/api/admin/collections/c1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed', slug: 'taken-by-another-collection' }),
      })
    )

    const body = mockCollectionsService.update.mock.calls[0]?.[2] as Record<string, unknown>
    expect('slug' in body).toBe(false)
    expect(body.name).toBe('Renamed')
  })
})
