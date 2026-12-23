import { beforeEach, describe, expect, it, vi } from 'bun:test'

const mockedEdenGet = vi.fn()
const mockedEdenPost = vi.fn()
const mockedEdenPut = vi.fn()
const mockedEdenDelete = vi.fn()
const mockedEdenPostForTenant = vi.fn()
const mockedEdenPutForTenant = vi.fn()
const mockedEdenDeleteForTenant = vi.fn()

let mockCurrentTenantSlug: string | null = null

vi.mock('@/lib/tenant-storage', () => ({
  getCurrentTenantSlug: () => mockCurrentTenantSlug,
}))

vi.mock('@/lib/eden-client', () => ({
  edenGet: mockedEdenGet,
  edenPost: mockedEdenPost,
  edenPut: mockedEdenPut,
  edenDelete: mockedEdenDelete,
  edenPostForTenant: mockedEdenPostForTenant,
  edenPutForTenant: mockedEdenPutForTenant,
  edenDeleteForTenant: mockedEdenDeleteForTenant,
}))

const mockCommandQueueItems: Array<{
  id: number
  envelope: Record<string, unknown>
  status: string
  createdAt: string
  tenantSlug?: string
  claimedAt?: string
  concurrentRetries?: number
}> = []
const mockUpdate = vi.fn().mockImplementation(async (id: number, changes: Record<string, unknown>) => {
  const item = mockCommandQueueItems.find((candidate) => candidate.id === id)
  if (item) Object.assign(item, changes)
  return 1
})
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
      where: vi.fn().mockImplementation((selector: unknown) => {
        // Ticket 40: object-form where({id, status}) is the CAS claim path.
        if (
          selector !== null &&
          typeof selector === 'object' &&
          !Array.isArray(selector) &&
          'id' in selector
        ) {
          const wanted = selector as { id: number; status: string }
          return {
            modify: vi.fn().mockImplementation(async (changes: Record<string, unknown>) => {
              const item = mockCommandQueueItems.find((candidate) => candidate.id === wanted.id)
              if (!item || item.status !== wanted.status) return 0
              Object.assign(item, changes)
              return 1
            }),
          }
        }
        return {
          equals: vi.fn().mockImplementation((key: unknown) => ({
            toArray: vi.fn().mockImplementation(() => {
              const wanted = Array.isArray(key) ? key[1] : 'pending'
              return Promise.resolve(mockCommandQueueItems.filter((i) => i.status === wanted))
            }),
            count: vi.fn().mockResolvedValue(0),
          })),
        }
      }),
      update: (...args: unknown[]) => mockUpdate(...(args as [number, Record<string, unknown>])),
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

const { buildPushIdempotencyKey, pullChanges, pushPendingCommands, sync } = await import(
  `./sync-engine`
)

type QueuedCommand = (typeof mockCommandQueueItems)[number]

const stamp = (seconds: number) => `2026-01-15T10:00:${String(seconds).padStart(2, '0')}.000Z`
const BASE_TIME = stamp(0)

function queueCommand(
  id: number,
  envelope: Record<string, unknown>,
  opts: { createdAt?: string; tenantSlug?: string; concurrentRetries?: number } = {}
): QueuedCommand {
  const item: QueuedCommand = {
    id,
    envelope,
    status: 'pending',
    createdAt: opts.createdAt ?? BASE_TIME,
    tenantSlug: opts.tenantSlug ?? '__global__',
    ...(opts.concurrentRetries === undefined ? {} : { concurrentRetries: opts.concurrentRetries }),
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
  // Ticket 40: every sent command now also carries a per-command
  // `idempotencyKey` derived from its queue rows; strip it for the shape
  // assertions (its exact value is asserted in the dedicated test below).
  const call = mockedEdenPostForTenant.mock.calls.at(-1)
  expect(call?.[0]).toBe('/admin/sync/push')
  expect(call?.[2]).toBe(tenantSlug)
  const sent = (call?.[1] as { commands: Array<Record<string, unknown>> }).commands
  expect(sent.map(({ idempotencyKey: _key, ...rest }) => rest)).toEqual(commands)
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
    mockCurrentTenantSlug = null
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

  // R16 P3 (MAIN parity): versioned updates never coalesce — the CAS pin
  // belongs to exactly one command; merging would silently drop it.
  it('does not coalesce updateEntry commands carrying optimisticVersion', async () => {
    queueUpdateEntry(12, { entryId: 'entry-1', data: { title: 'First Edit' } }, stamp(0), 1)
    queueUpdateEntry(13, { entryId: 'entry-1', data: { subtitle: 'Second Edit' } }, stamp(1), 2)
    mockedEdenPostForTenant.mockImplementation(
      async (_path: string, payload: { commands: Array<{ payload: { entryId: string } }> }) =>
        successResults(payload.commands.map((c) => c.payload.entryId))
    )

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    expectPushSent([
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { title: 'First Edit' } },
        optimisticVersion: 1,
        timestamp: stamp(0),
      },
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { subtitle: 'Second Edit' } },
        optimisticVersion: 2,
        timestamp: stamp(1),
      },
    ])
  })

  // R16 P3 (MAIN parity): only ADJACENT updates coalesce; an intervening
  // command is a barrier, so ordering/side effects are preserved.
  it('does not coalesce non-consecutive updateEntry commands for the same entry', async () => {
    queueUpdateEntry(21, { entryId: 'entry-1', data: { title: 'A' } }, stamp(0))
    queueUpdateEntry(22, { entryId: 'entry-2', data: { title: 'Other' } }, stamp(1))
    queueUpdateEntry(23, { entryId: 'entry-1', data: { description: 'B' } }, stamp(2))
    mockedEdenPostForTenant.mockImplementation(
      async (_path: string, payload: { commands: Array<{ payload: { entryId: string } }> }) =>
        successResults(payload.commands.map((c) => c.payload.entryId))
    )

    const result = await pushPendingCommands()

    expect(result.synced).toBe(3)
    expectPushSent([
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { title: 'A' } },
        timestamp: stamp(0),
      },
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-2', data: { title: 'Other' } },
        timestamp: stamp(1),
      },
      {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { description: 'B' } },
        timestamp: stamp(2),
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

  it('pushes only queued commands for the current tenant scope', async () => {
    mockCurrentTenantSlug = 'tenant-a'
    const itemA = queueCommand(20, { type: 'createEntry', payload: { collectionId: 'col-1' } }, {
      createdAt: stamp(0),
      tenantSlug: 'tenant-a',
    })
    queueCommand(21, { type: 'createEntry', payload: { collectionId: 'col-2' } }, {
      createdAt: stamp(1),
      tenantSlug: 'tenant-b',
    })
    mockedEdenPostForTenant.mockResolvedValue(successResults(['entry-1']))

    const result = await pushPendingCommands()

    // Tenant B's command stays pending until tenant B is selected; it must
    // never replay under tenant A's route (or any other tenant's).
    expect(result.synced).toBe(1)
    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(1)
    expectPushSent([itemA.envelope], 'tenant-a')
    expect(mockUpdate).not.toHaveBeenCalledWith(21, expect.objectContaining({ status: 'synced' }))
  })

  it('replays httpMutation commands as direct HTTP calls', async () => {
    const item = queueHttpMutation(30, {
      method: 'POST',
      path: '/admin/webhooks',
      body: { url: 'https://example.com' },
    })
    mockedEdenPostForTenant.mockResolvedValueOnce({ id: 'w1' })

    const result = await pushPendingCommands()

    // Ticket 7: replay is pinned to the row's own scope (global here).
    // R8 P1#12: replay carries stable per-row key + abort signal (4th arg).
    expect(mockedEdenPostForTenant).toHaveBeenCalledWith(
      '/admin/webhooks',
      { url: 'https://example.com' },
      null,
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^httpmut:/), signal: expect.any(AbortSignal) })
    )
    expect(mockedEdenPost).not.toHaveBeenCalled()
    expect(result.synced).toBe(1)
    // Ticket 40: the CAS claim stamps `claimedAt` via modify(), not update().
    expect(item.claimedAt).toEqual(expect.any(String))
    expectQueueUpdate(30, 'synced')
  })

  it('replays httpMutation PUT and DELETE commands', async () => {
    queueHttpMutation(31, { method: 'PUT', path: '/admin/webhooks/w1', body: { status: 'disabled' } }, stamp(0))
    queueHttpMutation(32, { method: 'DELETE', path: '/admin/webhooks/w2' }, stamp(1))
    mockedEdenPutForTenant.mockResolvedValueOnce({ id: 'w1' })
    mockedEdenDeleteForTenant.mockResolvedValueOnce(undefined)

    const result = await pushPendingCommands()

    expect(mockedEdenPutForTenant).toHaveBeenCalledWith('/admin/webhooks/w1', { status: 'disabled' }, null, expect.objectContaining({ idempotencyKey: expect.stringMatching(/^httpmut:/), signal: expect.any(AbortSignal) }))
    expect(mockedEdenDeleteForTenant).toHaveBeenCalledWith('/admin/webhooks/w2', null, expect.objectContaining({ idempotencyKey: expect.stringMatching(/^httpmut:/), signal: expect.any(AbortSignal) }))
    expect(result.synced).toBe(2)
  })

  it('marks httpMutation as conflicted on 4xx error', async () => {
    queueHttpMutation(33, { method: 'POST', path: '/admin/webhooks', body: {} })
    const clientError = new Error('Bad Request')
    ;(clientError as unknown as { status: number }).status = 400
    mockedEdenPostForTenant.mockRejectedValueOnce(clientError)

    const result = await pushPendingCommands()

    expect(result.failed).toBe(1)
    expectQueueUpdate(33, 'conflicted', { error: 'Bad Request' })
  })

  it('replays interleaved queue in strict id order (ticket 40)', async () => {
    queueHttpMutation(40, { method: 'POST', path: '/admin/webhooks', body: {} })
    queueCommand(
      41,
      { type: 'updateEntry', payload: { entryId: 'e1', data: { title: 'T' } } },
      { createdAt: stamp(1) }
    )
    queueHttpMutation(
      42,
      { method: 'DELETE', path: '/admin/webhooks/w1' },
      stamp(2)
    )
    queueCommand(
      43,
      { type: 'createEntry', payload: { collectionId: 'col-1' } },
      { createdAt: stamp(3) }
    )
    mockedEdenPostForTenant.mockResolvedValueOnce({ id: 'w1' })
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['e1']))
    mockedEdenDeleteForTenant.mockResolvedValueOnce(undefined)
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1']))

    const result = await pushPendingCommands()

    expect(result.synced).toBe(4)
    // Dispatch order follows queue ids: http(40) → push update(41) →
    // http DELETE(42) → push create(43). An edit followed by an offline
    // delete must never see the DELETE overtake it.
    const calls = mockedEdenPostForTenant.mock.calls.map((call) => call[0])
    expect(calls).toEqual(['/admin/webhooks', '/admin/sync/push', '/admin/sync/push'])
    expect(mockedEdenDeleteForTenant).toHaveBeenCalledWith('/admin/webhooks/w1', null, expect.objectContaining({ idempotencyKey: expect.stringMatching(/^httpmut:/), signal: expect.any(AbortSignal) }))
    const deleteOrder =
      mockedEdenDeleteForTenant.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
    const firstPushOrder = mockedEdenPostForTenant.mock.invocationCallOrder[1] ?? 0
    const secondPushOrder = mockedEdenPostForTenant.mock.invocationCallOrder[2] ?? 0
    expect(firstPushOrder).toBeLessThan(deleteOrder)
    expect(deleteOrder).toBeLessThan(secondPushOrder)
  })

  it('attaches a stable per-command idempotencyKey to pushed envelopes (ticket 40)', async () => {
    const envelope = { type: 'createEntry', payload: { title: 'Keyed' } }
    queueCommand(50, envelope)
    mockedEdenPostForTenant.mockResolvedValueOnce(successResults(['entry-1']))

    await pushPendingCommands()

    const sent = (
      mockedEdenPostForTenant.mock.calls[0]?.[1] as {
        commands: Array<Record<string, unknown>>
      }
    ).commands
    expect(sent[0]?.idempotencyKey).toMatch(/^sync:[0-9a-f]{16}:[0-9a-f]{16}$/)
    expect(sent[0]?.idempotencyKey).toBe(
      buildPushIdempotencyKey([50], envelope as never)
    )
  })

  it('re-queues CONCURRENT_REQUEST to pending with a bounded retry budget (ticket 40)', async () => {
    queueCommand(51, { type: 'createEntry', payload: {} })
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'failed',
          error: { code: 'CONCURRENT_REQUEST', message: 'still running' },
        },
      ],
    })

    const result = await pushPendingCommands()

    expect(result).toEqual({ synced: 0, conflicted: 0, failed: 0 })
    expectQueueUpdate(51, 'pending', { concurrentRetries: 1 })
  })

  it('retires CONCURRENT_REQUEST to conflicted once the retry budget is spent (ticket 40)', async () => {
    queueCommand(
      52,
      { type: 'createEntry', payload: {} },
      { concurrentRetries: 10 }
    )
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'failed',
          error: { code: 'CONCURRENT_REQUEST', message: 'still running' },
        },
      ],
    })

    const result = await pushPendingCommands()

    expect(result.failed).toBe(1)
    expectQueueUpdate(52, 'conflicted', { concurrentRetries: 11 })
  })

  it('retires a replayed server failure as conflicted (ticket 40)', async () => {
    queueCommand(53, { type: 'deleteEntry', payload: { entryId: 'e1' } })
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'failed',
          replayed: true,
          error: { code: 'NOT_FOUND', message: 'missing' },
        },
      ],
    })

    const result = await pushPendingCommands()

    expect(result.conflicted).toBe(1)
    expect(result.failed).toBe(0)
    expectQueueUpdate(53, 'conflicted', { error: 'missing' })
  })
})

describe('pullChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCurrentTenantSlug = null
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
    expect(mockedEdenGet).toHaveBeenCalledWith('/admin/sync/pull?cursor=0&limit=100', {
      tenantSlug: null,
        signal: expect.any(AbortSignal),
    })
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

  it('resumes pull from the current tenant cursor row, not the shared global row', async () => {
    mockCurrentTenantSlug = 'tenant-a'
    mockSyncStateGet.mockResolvedValue({ cursor: 42 })
    mockPullPage([], 42)

    const result = await pullChanges()

    expect(mockSyncStateGet).toHaveBeenCalledWith('tenant:tenant-a')
    expect(mockedEdenGet).toHaveBeenCalledWith('/admin/sync/pull?cursor=42&limit=100', {
      tenantSlug: 'tenant-a',
        signal: expect.any(AbortSignal),
    })
    expect(result.newCursor).toBe(42)
    expect(mockPut).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tenant:tenant-a', cursor: 42 })
    )
  })
})

describe('sync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCurrentTenantSlug = null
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
