import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { asMockedObj } from '../../../test-utils/typed-mock'

const mockDb = {} as D1Database
const mockEntriesService = {
  findAllWithLocale: vi.fn(),
  findByIdWithLocale: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  deleteById: vi.fn(),
}

const mockRelationsResolver = { populate: vi.fn() }

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: {} as KVNamespace, MEDIA: {} as R2Bucket },
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      resolve() {
        return { user: { id: 'u1' } }
      },
    },
  }),
}))

vi.mock('../../entries/entries.service', () => ({ entriesService: mockEntriesService }))
vi.mock('@/relations/relations.resolver', () => ({ relationsResolver: mockRelationsResolver }))

const { entriesController } = await import(`../../entries/entries.controller?bypass=${Date.now()}`)
const mockedEntriesService = asMockedObj(mockEntriesService)
const mockedRelationsResolver = asMockedObj(mockRelationsResolver)

describe('entriesController', () => {
  const app = new Elysia().use(entriesController)

  beforeEach(() => vi.clearAllMocks())

  it('GET / returns pagination meta and supports populate', async () => {
    mockedEntriesService.findAllWithLocale.mockResolvedValue({
      success: true,
      data: { entries: [{ id: 'e1' }], total: 1, page: 1, perPage: 20 },
    })
    mockedRelationsResolver.populate.mockResolvedValue({ id: 'e1', populated: true })

    const response = await app.handle(
      new Request('http://localhost/api/admin/entries?populate=author&depth=2')
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      success: boolean
      meta: { pagination: { total: number } }
    }
    expect(body.success).toBe(true)
    expect(body.meta.pagination.total).toBe(1)
    expect(mockedRelationsResolver.populate).toHaveBeenCalled()
  })

  it('GET /:id handles populate and service error envelope', async () => {
    mockedEntriesService.findByIdWithLocale.mockResolvedValueOnce({
      success: true,
      data: { id: 'e1' },
    })
    mockedRelationsResolver.populate.mockResolvedValueOnce({ id: 'e1', populated: true })

    const ok = await app.handle(
      new Request('http://localhost/api/admin/entries/e1?populate=author&depth=3')
    )
    expect(ok.status).toBe(200)

    mockedEntriesService.findByIdWithLocale.mockResolvedValueOnce({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })

    const err = await app.handle(new Request('http://localhost/api/admin/entries/missing'))
    expect(err.status).toBe(200)
  })

  it('POST/PUT/DELETE map statuses correctly', async () => {
    mockedEntriesService.create.mockResolvedValueOnce({ success: true, data: { id: 'e2' } })
    const created = await app.handle(
      new Request('http://localhost/api/admin/entries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collectionId: 'c1', data: {} }),
      })
    )
    expect(created.status).toBe(201)

    mockedEntriesService.create.mockResolvedValueOnce({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })
    const post404 = await app.handle(
      new Request('http://localhost/api/admin/entries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collectionId: 'c1', data: {} }),
      })
    )
    expect(post404.status).toBe(404)

    mockedEntriesService.update.mockResolvedValueOnce({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'bad' },
    })
    const put400 = await app.handle(
      new Request('http://localhost/api/admin/entries/e1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'draft' }),
      })
    )
    expect(put400.status).toBe(400)

    mockedEntriesService.deleteById.mockResolvedValueOnce({
      success: false,
      error: { code: 'NOT_FOUND', message: 'missing' },
    })
    const del404 = await app.handle(
      new Request('http://localhost/api/admin/entries/e1', { method: 'DELETE' })
    )
    expect(del404.status).toBe(404)
  })
})
