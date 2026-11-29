import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockUpdate = vi.fn()
const mockCreate = vi.fn()
const mockDelete = vi.fn()

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: 'u1' } }
      },
    },
  }),
}))

vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: {},
    tenantCtx: { tenant: { id: 't1' } },
    db: {},
    kv: {},
    r2: {},
  })),
}))

vi.mock('./entries.service', () => ({
  entriesService: {
    update: mockUpdate,
    create: mockCreate,
    deleteById: mockDelete,
    findByIds: vi.fn(),
    duplicate: vi.fn(),
    findByIdWithLocaleAndPopulate: vi.fn(),
    findAllWithLocaleAndPopulate: vi.fn(),
  },
}))

const { entriesController } = await import(`./entries.controller?bypass=${Date.now()}`)

describe('entries controller optimistic CAS + effects wiring', () => {
  const app = new Elysia().use(entriesController)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function put(body: Record<string, unknown>) {
    return app.handle(
      new Request('http://localhost/api/admin/entries/e1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    )
  }

  it('wires body.optimisticVersion through to the service (not undefined)', async () => {
    mockUpdate.mockResolvedValue({ success: true, data: { id: 'e1', version: 8 } })
    const response = await put({ data: { title: 'x' }, optimisticVersion: 7 })
    expect(response.status).toBe(200)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    const args = mockUpdate.mock.calls[0]!
    expect(args[1]).toBe('e1')
    expect(args[2]).toEqual({ data: { title: 'x' } }) // optimisticVersion stripped from input
    expect(args[4]).toBe(7)
    expect(args[5]).toBe('t1')
    // Effects context supplied so REST mutations run publishing side effects.
    expect(args[6]).toEqual(expect.objectContaining({ userId: 'u1' }))
  })

  it('maps VERSION_CONFLICT to HTTP 409', async () => {
    mockUpdate.mockResolvedValue({
      success: false,
      error: { code: 'VERSION_CONFLICT', message: 'Expected version 7 but found 8' },
    })
    const response = await put({ data: { title: 'x' }, optimisticVersion: 7 })
    expect(response.status).toBe(409)
    const payload = (await response.json()) as { error: { code: string } }
    expect(payload.error.code).toBe('VERSION_CONFLICT')
  })

  it('omitting optimisticVersion keeps last-write-wins behavior (undefined)', async () => {
    mockUpdate.mockResolvedValue({ success: true, data: { id: 'e1' } })
    const response = await put({ data: { title: 'x' } })
    expect(response.status).toBe(200)
    expect(mockUpdate.mock.calls[0]![4]).toBeUndefined()
  })

  it('POST create supplies an effects context', async () => {
    mockCreate.mockResolvedValue({ success: true, data: { id: 'e2' } })
    const response = await app.handle(
      new Request('http://localhost/api/admin/entries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collectionId: 'c1', data: {} }),
      })
    )
    expect(response.status).toBe(201)
    const args = mockCreate.mock.calls[0]!
    expect(args[3]).toBe('t1')
    expect(args[4]).toEqual(expect.objectContaining({ userId: 'u1' }))
  })

  it('DELETE supplies an effects context', async () => {
    mockDelete.mockResolvedValue({ success: true, data: { id: 'e1' } })
    const response = await app.handle(
      new Request('http://localhost/api/admin/entries/e1', { method: 'DELETE' })
    )
    expect(response.status).toBe(200)
    const args = mockDelete.mock.calls[0]!
    expect(args[2]).toBe('t1')
    expect(args[3]).toBeDefined()
  })
})