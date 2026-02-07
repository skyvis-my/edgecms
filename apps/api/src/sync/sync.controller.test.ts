import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockSelect = vi.fn()
const mockDb = {
  select: mockSelect,
}
const mockKv = {} as KVNamespace
const mockExecuteCommand = vi.fn()
const mockFindEntryById = vi.fn()

vi.mock('cloudflare:workers', () => ({
  env: { DB: mockDb, CACHE: mockKv, MEDIA: {} as R2Bucket },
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

vi.mock('@/commands/engine', () => ({ executeCommand: mockExecuteCommand }))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: mockFindEntryById,
  },
}))
vi.mock('@/tenants/tenant-context', () => ({
  hasTenantContext: () => false,
  resolveTenantBindings: () => ({ db: mockDb, kv: mockKv, r2: {} as R2Bucket }),
}))

const { syncController } = await import('./sync.controller?bypass=' + Date.now())

describe('syncController', () => {
  const app = new Elysia().use(syncController)

  beforeEach(() => {
    vi.clearAllMocks()
    mockFindEntryById.mockResolvedValue({
      id: 'entry-1',
      version: 7,
      data: { title: 'server' },
      collectionId: 'c1',
      slug: 'entry-1',
      status: 'draft',
      createdAt: 't',
      updatedAt: 't',
      publishAt: null,
      unpublishAt: null,
    })

    const limit = vi.fn().mockResolvedValue([])
    const orderBy = vi.fn(() => ({ limit }))
    const where = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ where }))
    mockSelect.mockReturnValue({ from })
  })

  it('GET /pull returns change batch and hasMore', async () => {
    const changes = [
      { sequence: 1, id: 'c1', entityType: 'entry', entityId: 'e1', commandId: 'cmd1', changeType: 'create', payload: {}, timestamp: 't1' },
      { sequence: 2, id: 'c2', entityType: 'entry', entityId: 'e2', commandId: 'cmd2', changeType: 'update', payload: {}, timestamp: 't2' },
    ]

    const limit = vi.fn().mockResolvedValue(changes)
    const orderBy = vi.fn(() => ({ limit }))
    const where = vi.fn(() => ({ orderBy }))
    const from = vi.fn(() => ({ where }))
    mockSelect.mockReturnValue({ from })

    const response = await app.handle(new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=1'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data.hasMore).toBe(true)
    expect(body.data.cursor).toBe(1)
  })

  it('POST /push validates non-empty commands', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands: [] }),
      })
    )

    expect(response.status).toBe(400)
  })

  it('POST /push returns success/conflict/failed statuses', async () => {
    mockExecuteCommand
      .mockResolvedValueOnce({ status: 'success', data: { id: 'ok' } })
      .mockResolvedValueOnce({ status: 'failed', error: { code: 'VERSION_CONFLICT', message: 'conflict' } })
      .mockResolvedValueOnce({ status: 'failed', error: { code: 'INTERNAL_ERROR', message: 'nope' } })

    const commands = [
      { type: 'createEntry', payload: {}, actor: { userId: 'x', source: 'sync' }, timestamp: new Date().toISOString() },
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { title: 'client title' } },
        actor: { userId: 'x', source: 'sync' },
        timestamp: new Date().toISOString(),
      },
      { type: 'deleteEntry', payload: {}, actor: { userId: 'x', source: 'sync' }, timestamp: new Date().toISOString() },
    ]

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commands }),
      })
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data.results[0].status).toBe('success')
    expect(body.data.results[1].status).toBe('conflict')
    expect(body.data.results[1].serverState.version).toBe(7)
    expect(body.data.results[1].serverState.conflictingFields).toEqual(['title'])
    expect(body.data.results[2].status).toBe('failed')
  })

  it('POST /push catches thrown execution errors', async () => {
    mockExecuteCommand.mockRejectedValueOnce(new Error('boom'))

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          commands: [
            { type: 'createEntry', payload: {}, actor: { userId: 'x', source: 'sync' }, timestamp: new Date().toISOString() },
          ],
        }),
      })
    )

    const body = await response.json()
    expect(body.data.results[0].status).toBe('failed')
    expect(body.data.results[0].error.code).toBe('INTERNAL_ERROR')
  })
})
