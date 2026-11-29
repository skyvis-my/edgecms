import { beforeEach, describe, expect, it, vi } from 'bun:test'

const mockedEdenGet = vi.fn()
const mockedEdenPost = vi.fn()
const mockedEdenPut = vi.fn()
const mockedEdenDelete = vi.fn()
const mockedEdenPostForTenant = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet: mockedEdenGet,
  edenPost: mockedEdenPost,
  edenPut: mockedEdenPut,
  edenDelete: mockedEdenDelete,
  edenPostForTenant: mockedEdenPostForTenant,
}))

const mockCommandQueueItems: Array<{
  id: number
  envelope: Record<string, unknown>
  status: string
  createdAt: string
  tenantSlug?: string
}> = []
const mockUpdate = vi.fn().mockResolvedValue(1)
const mockPut = vi.fn().mockResolvedValue(undefined)
const mockDelete = vi.fn().mockResolvedValue(undefined)
const mockBulkPut = vi.fn().mockResolvedValue(undefined)
const mockBulkDelete = vi.fn().mockResolvedValue(undefined)
const mockSyncStateGet = vi.fn().mockResolvedValue({ cursor: 0 })

function mockedRecordStore() {
  return {
    bulkPut: (...args: unknown[]) => mockBulkPut(...args),
    bulkDelete: (...args: unknown[]) => mockBulkDelete(...args),
    put: (...args: unknown[]) => mockPut(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  }
}

vi.mock('./local-db', () => ({
  db: {
    commandQueue: {
      where: vi.fn().mockImplementation(() => ({
        equals: vi.fn().mockImplementation(() => ({
          toArray: vi
            .fn()
            .mockImplementation(() =>
              Promise.resolve(mockCommandQueueItems.filter((i) => i.status === 'pending'))
            ),
          count: vi.fn().mockResolvedValue(0),
        })),
      })),
      update: (...args: unknown[]) => mockUpdate(...args),
    },
    collections: mockedRecordStore(),
    entries: mockedRecordStore(),
    relations: mockedRecordStore(),
    syncState: {
      get: (...args: unknown[]) => mockSyncStateGet(...args),
      put: (...args: unknown[]) => mockPut(...args),
    },
    transaction: vi
      .fn()
      .mockImplementation(async (_mode: string, _tables: unknown, fn: () => Promise<void>) => {
        await fn()
      }),
  },
}))

const { pullChanges, pushPendingCommands, sync } = await import(
  `./sync-engine?bypass=${Date.now()}`
)

type QueuedCommand = (typeof mockCommandQueueItems)[number]

const stamp = (seconds: number) => `2026-01-15T10:00:${String(seconds).padStart(2, '0')}.000Z`
const BASE_TIME = stamp(0)

function queueCommand(
  id: number,
  envelope: Record<string, unknown>,
  opts: { createdAt?: string; tenantSlug?: string } = {}
): QueuedCommand {
  const item: QueuedCommand = {
    id,
    envelope,
    status: 'pending',
    createdAt: opts.createdAt ?? BASE_TIME,
    ...(opts.tenantSlug === undefined ? {} : { tenantSlug: opts.tenantSlug }),
  }
  mockCommandQueueItems.push(item)
  return item
}

function queueUpdateEntry(
  id: number,
  payload: Record<string, unknown>,
  at: string,
  optimisticVersion?: number
) {
  return queueCommand(
    id,
    {
      type: 'updateEntry',
      payload,
      ...(optimisticVersion === undefined ? {} : { optimisticVersion }),
      timestamp: at,
    },
    { createdAt: at }
  )
}

function queueHttpMutation(id: number, payload: Record<string, unknown>, at = BASE_TIME) {
  return queueCommand(
    id,
    {
      type: 'httpMutation',
      payload,
      actor: { userId: 'local', source: 'admin' },
      timestamp: at,
    },
    { createdAt: at }
  )
}

const successResults = (entryIds: string[]) => ({
  results: entryIds.map((id, index) => ({ index, status: 'success', data: { id } })),
})

function expectPushSent(commands: unknown[], tenantSlug: string | null = null) {
  expect(mockedEdenPostForTenant).toHaveBeenCalledWith('/admin/sync/push', { commands }, tenantSlug)
}

function expectQueueUpdate(id: number, status: string, extra: Record<string, unknown> = {}) {
  expect(mockUpdate).toHaveBeenCalledWith(id, expect.objectContaining({ status, ...extra }))
}

function pullChange(
  sequence: number,
  entityId: string,
  opts: {
    entityType?: string
    changeType?: string
    payload?: Record<string, unknown>
    at?: string
  } = {}
) {
  return {
    sequence,
    id: `cl-${sequence}`,
    entityType: opts.entityType ?? 'entry',
    entityId,
    commandId: `cmd-${sequence}`,
    changeType: opts.changeType ?? 'create',
    payload: opts.payload ?? { id: entityId },
    timestamp: opts.at ?? BASE_TIME,
  }
}

function mockPullPage(changes: unknown[], cursor: number, hasMore = false) {
  mockedEdenGet.mockResolvedValueOnce({ changes, cursor, hasMore })
}

describe('pushPendingCommands', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCommandQueueItems.length = 0
  })

  it('returns zero summary when no pending commands', async () => {
    const result = await pushPendingCommands()

    expect(result).toEqual({ synced: 0, conflicted: 0, failed: 0 })
    expect(mockedEdenPostForTenant).not.toHaveBeenCalled()
  })

  it('pushes pending commands to the server', async () => {
    const item = queueCommand(1, { type: 'createEntry', payload: { title: 'Test' } })
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1']))

    const result = await pushPendingCommands()

    expectPushSent([item.envelope])
    expect(result).toEqual({ synced: 1, conflicted: 0, failed: 0 })
  })

  it('handles conflict results correctly', async () => {
    queueCommand(2, { type: 'updateEntry', payload: { entryId: 'e1' } })
    const serverState = {
      entry: { id: 'e1', title: 'Server title' },
      version: 5,
      conflictingFields: ['title'],
    }
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'conflict',
          serverState,
          error: { code: 'VERSION_CONFLICT', message: 'Version mismatch' },
        },
      ],
    })

    const result = await pushPendingCommands()

    expect(result.conflicted).toBe(1)
    expectQueueUpdate(2, 'conflicted', { serverState, error: 'Version mismatch' })
  })

  it('coalesces consecutive updateEntry commands for the same entry', async () => {
    queueUpdateEntry(10, { entryId: 'entry-1', data: { title: 'Draft' } }, stamp(0))
    queueUpdateEntry(11, { entryId: 'entry-1', data: { subtitle: 'Hello' }, status: 'published' }, stamp(1))
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1']))

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    expectPushSent([
      {
        type: 'updateEntry',
        payload: {
          entryId: 'entry-1',
          data: { title: 'Draft', subtitle: 'Hello' },
          status: 'published',
        },
        timestamp: stamp(1),
      },
    ])
    expectQueueUpdate(10, 'synced')
    expectQueueUpdate(11, 'synced')
  })

  it('coalesces updateEntry commands with optimisticVersion preserving initial version', async () => {
    queueUpdateEntry(12, { entryId: 'entry-1', data: { title: 'First Edit' } }, stamp(0), 1)
    queueUpdateEntry(13, { entryId: 'entry-1', data: { subtitle: 'Second Edit' } }, stamp(1), 2)
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1']))

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    expectPushSent([
      {
        type: 'updateEntry',
        payload: {
          entryId: 'entry-1',
          data: { title: 'First Edit', subtitle: 'Second Edit' },
        },
        optimisticVersion: 1,
        timestamp: stamp(1),
      },
    ])
  })

  it('coalesces non-consecutive updateEntry commands for the same entry', async () => {
    queueUpdateEntry(21, { entryId: 'entry-1', data: { title: 'A' } }, stamp(0))
    queueUpdateEntry(22, { entryId: 'entry-2', data: { title: 'Other' } }, stamp(1))
    queueUpdateEntry(23, { entryId: 'entry-1', data: { description: 'B' } }, stamp(2))
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1', 'entry-2']))

    const result = await pushPendingCommands()

    expect(result.synced).toBe(3)
    expectPushSent([
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { title: 'A', description: 'B' } },
        timestamp: stamp(2),
      },
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-2', data: { title: 'Other' } },
        timestamp: stamp(1),
      },
    ])
  })

  it('handles failed results correctly', async () => {
    queueCommand(3, { type: 'deleteEntry', payload: { entryId: 'e1' } })
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'failed', error: 'Not found' }],
    })

    const result = await pushPendingCommands()

    expect(result.failed).toBe(1)
  })

  it('reverts commands to pending on network error', async () => {
    queueCommand(4, { type: 'createEntry', payload: {} })
    mockedEdenPostForTenant.mockRejectedValueOnce(new Error('Network error'))

    await expect(pushPendingCommands()).rejects.toThrow('Network error')

    expect(mockUpdate).toHaveBeenCalledWith(4, { status: 'pending' })
  })

  it('pushes queued commands using each command tenant context', async () => {
    const itemA = queueCommand(20, { type: 'createEntry', payload: { collectionId: 'col-1' } }, {
      createdAt: stamp(0),
      tenantSlug: 'tenant-a',
    })
    const itemB = queueCommand(21, { type: 'createEntry', payload: { collectionId: 'col-2' } }, {
      createdAt: stamp(1),
      tenantSlug: 'tenant-b',
    })
    mockedEdenPostForTenant.mockResolvedValue(successResults(['entry-1']))

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(2)
    expectPushSent([itemA.envelope], 'tenant-a')
    expectPushSent([itemB.envelope], 'tenant-b')
  })

  it('replays httpMutation commands as direct HTTP calls', async () => {
    queueHttpMutation(30, {
      method: 'POST',
      path: '/admin/webhooks',
      body: { url: 'https://example.com' },
    })
    mockedEdenPost.mockResolvedValueOnce({ id: 'w1' })

    const result = await pushPendingCommands()

    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/webhooks', {
      url: 'https://example.com',
    })
    expect(mockedEdenPostForTenant).not.toHaveBeenCalled()
    expect(result.synced).toBe(1)
    expect(mockUpdate).toHaveBeenCalledWith(30, { status: 'syncing' })
    expectQueueUpdate(30, 'synced')
  })

  it('replays httpMutation PUT and DELETE commands', async () => {
    queueHttpMutation(31, { method: 'PUT', path: '/admin/webhooks/w1', body: { status: 'disabled' } }, stamp(0))
    queueHttpMutation(32, { method: 'DELETE', path: '/admin/webhooks/w2' }, stamp(1))
    mockedEdenPut.mockResolvedValueOnce({ id: 'w1' })
    mockedEdenDelete.mockResolvedValueOnce(undefined)

    const result = await pushPendingCommands()

    expect(mockedEdenPut).toHaveBeenCalledWith('/admin/webhooks/w1', { status: 'disabled' })
    expect(mockedEdenDelete).toHaveBeenCalledWith('/admin/webhooks/w2')
    expect(result.synced).toBe(2)
  })

  it('marks httpMutation as conflicted on 4xx error', async () => {
    queueHttpMutation(33, { method: 'POST', path: '/admin/webhooks', body: {} })
    const clientError = new Error('Bad Request')
    ;(clientError as unknown as { status: number }).status = 400
    mockedEdenPost.mockRejectedValueOnce(clientError)

    const result = await pushPendingCommands()

    expect(result.failed).toBe(1)
    expectQueueUpdate(33, 'conflicted', { error: 'Bad Request' })
  })

  it('processes httpMutation commands before regular commands', async () => {
    queueHttpMutation(40, { method: 'POST', path: '/admin/webhooks', body: {} })
    queueCommand(41, { type: 'createEntry', payload: { collectionId: 'col-1' } }, {
      createdAt: stamp(1),
    })
    mockedEdenPost.mockResolvedValueOnce({ id: 'w1' })
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1']))

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/webhooks', {})
    expectPushSent([{ type: 'createEntry', payload: { collectionId: 'col-1' } }])
  })
})

describe('pullChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSyncStateGet.mockResolvedValue({ cursor: 0 })
  })

  it('fetches changes from server and applies them', async () => {
    mockPullPage(
      [pullChange(1, 'entry-1', { payload: { id: 'entry-1', title: 'New Entry' } })],
      1
    )

    const result = await pullChanges()

    expect(result.changesApplied).toBe(1)
    expect(result.newCursor).toBe(1)
    expect(mockedEdenGet).toHaveBeenCalledWith('/admin/sync/pull?cursor=0&limit=100')
    expect(mockBulkPut).toHaveBeenCalledWith([{ id: 'entry-1', title: 'New Entry' }])
  })

  it('applies collection changes', async () => {
    mockPullPage([
      pullChange(1, 'col-1', {
        entityType: 'collection',
        changeType: 'update',
        payload: { id: 'col-1', name: 'Updated' },
      }),
    ], 1)

    await pullChanges()

    expect(mockBulkPut).toHaveBeenCalledWith([{ id: 'col-1', name: 'Updated' }])
  })

  it('handles delete changes', async () => {
    mockPullPage([pullChange(1, 'entry-1', { changeType: 'delete', payload: {} })], 1)

    await pullChanges()

    expect(mockBulkDelete).toHaveBeenCalledWith(['entry-1'])
  })

  it('returns zero changes when server has none', async () => {
    mockPullPage([], 0)

    const result = await pullChanges()

    expect(result.changesApplied).toBe(0)
    expect(result.newCursor).toBe(0)
  })

  it('paginates when hasMore is true', async () => {
    mockPullPage([pullChange(1, 'e-1')], 1, true)
    mockPullPage([pullChange(2, 'e-2', { at: stamp(1) })], 2)

    const result = await pullChanges()

    expect(result.changesApplied).toBe(2)
    expect(result.newCursor).toBe(2)
    expect(mockedEdenGet).toHaveBeenCalledTimes(2)
  })
})

describe('sync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCommandQueueItems.length = 0
    mockSyncStateGet.mockResolvedValue({ cursor: 0 })
  })

  it('runs push-before-pull and returns combined summary', async () => {
    mockedEdenGet.mockResolvedValueOnce({ changes: [], cursor: 0, hasMore: false })

    const result = await sync()

    expect(result.push).toEqual({ synced: 0, conflicted: 0, failed: 0 })
    expect(result.pull).toEqual({ changesApplied: 0, newCursor: 0 })
  })
})
