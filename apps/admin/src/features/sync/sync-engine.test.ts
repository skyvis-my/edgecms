import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { CommandEnvelope } from '@/features/commands/command-builder'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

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

// Mock local-db with chainable Dexie-like API
const mockCommandQueueItems: Array<{
  id: number
  envelope: Record<string, unknown>
  status: string
  createdAt: string
  tenantSlug?: string
  // EXTENDED test doubles (this ticket): the fields `update` writes back.
  syncedAt?: string
  error?: string
  serverState?: Record<string, unknown>
}> = []
const mockUpdate = vi.fn().mockResolvedValue(1)
const mockPut = vi.fn().mockResolvedValue(undefined)
const mockDelete = vi.fn().mockResolvedValue(undefined)
const mockBulkPut = vi.fn().mockResolvedValue(undefined)
const mockBulkDelete = vi.fn().mockResolvedValue(undefined)
const mockSyncStateGet = vi.fn().mockResolvedValue({ cursor: 0 })

vi.mock('./local-db', async () => {
  const actual = await import('./local-db?engineReal')
  return {
    ...actual,
    db: {
    commandQueue: {
      where: vi.fn().mockImplementation(() => ({
        equals: vi.fn().mockImplementation(() => ({
          toArray: vi.fn().mockImplementation(() => {
            // Fixtures pushed without tenantSlug model rows queued in the
            // global view, whose writers stamp '__global__' (ticket 7:
            // unstamped rows are unassigned and never drain).
            return Promise.resolve(
              mockCommandQueueItems
                .filter((i) => i.status === 'pending')
                .map((i) => (i.tenantSlug === undefined ? { ...i, tenantSlug: '__global__' } : i))
            )
          }),
          count: vi.fn().mockResolvedValue(0),
        })),
      })),
      // EXTENDED test double (this ticket): `update` now applies the patch to the
      // in-memory row the way Dexie does, so replay tests can assert on the
      // resulting queue contents instead of only on the calls.
      update: (...args: unknown[]) => {
        mockUpdate(...args)
        const [id, changes] = args as [number, Record<string, unknown>]
        const item = mockCommandQueueItems.find((i) => i.id === id)
        if (item) Object.assign(item, changes)
        return Promise.resolve(1)
      },
    },
    collections: {
      bulkPut: (...args: unknown[]) => mockBulkPut(...args),
      bulkDelete: (...args: unknown[]) => mockBulkDelete(...args),
      put: (...args: unknown[]) => mockPut(...args),
      delete: (...args: unknown[]) => mockDelete(...args),
    },
    entries: {
      bulkPut: (...args: unknown[]) => mockBulkPut(...args),
      bulkDelete: (...args: unknown[]) => mockBulkDelete(...args),
      put: (...args: unknown[]) => mockPut(...args),
      delete: (...args: unknown[]) => mockDelete(...args),
    },
    relations: {
      bulkPut: (...args: unknown[]) => mockBulkPut(...args),
      bulkDelete: (...args: unknown[]) => mockBulkDelete(...args),
      put: (...args: unknown[]) => mockPut(...args),
      delete: (...args: unknown[]) => mockDelete(...args),
    },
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
  }
})

const { buildPushIdempotencyKey, pullChanges, pushPendingCommands, sync } = await import(
  `./sync-engine?bypass=${Date.now()}`
)

/** The command bodies the engine handed to POST /admin/sync/push on call `n`. */
function pushedCommands(callIndex: number): Array<Record<string, unknown>> {
  const call = mockedEdenPostForTenant.mock.calls[callIndex]
  if (!call) throw new Error(`no /admin/sync/push request recorded at call ${callIndex}`)
  return (call[1] as { commands: Array<Record<string, unknown>> }).commands
}

function pushedKeys(callIndex: number): string[] {
  return pushedCommands(callIndex).map((command) => command.idempotencyKey as string)
}

/** The key the engine must derive for `envelope` as persisted under `queueIds`. */
function expectedKey(queueIds: number[], envelope: Record<string, unknown>): string {
  return buildPushIdempotencyKey(queueIds, envelope as unknown as CommandEnvelope)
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
    mockCommandQueueItems.push({
      id: 1,
      envelope: { type: 'createEntry', payload: { title: 'Test' } },
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    })

    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }],
    })

    const result = await pushPendingCommands()

    // RESTATED (contract change, reported): the push envelope now carries a
    // per-command `idempotencyKey`, so the body is the stored envelope plus that
    // key. The derivation itself is pinned by the key-stability tests below.
    expect(mockedEdenPostForTenant).toHaveBeenCalledWith(
      '/admin/sync/push',
      {
        commands: [
          {
            ...mockCommandQueueItems[0].envelope,
            idempotencyKey: expectedKey([1], mockCommandQueueItems[0].envelope),
          },
        ],
      },
      null
    )
    expect(result.synced).toBe(1)
    expect(result.conflicted).toBe(0)
    expect(result.failed).toBe(0)
  })

  it('handles conflict results correctly', async () => {
    mockCommandQueueItems.push({
      id: 2,
      envelope: { type: 'updateEntry', payload: { entryId: 'e1' } },
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    })

    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'conflict',
          serverState: {
            entry: { id: 'e1', title: 'Server title' },
            version: 5,
            conflictingFields: ['title'],
          },
          error: { code: 'VERSION_CONFLICT', message: 'Version mismatch' },
        },
      ],
    })

    const result = await pushPendingCommands()

    expect(result.conflicted).toBe(1)
    expect(mockUpdate).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        status: 'conflicted',
        serverState: {
          entry: { id: 'e1', title: 'Server title' },
          version: 5,
          conflictingFields: ['title'],
        },
        error: 'Version mismatch',
      })
    )
  })

  it('coalesces consecutive updateEntry commands for the same entry', async () => {
    mockCommandQueueItems.push(
      {
        id: 10,
        envelope: {
          type: 'updateEntry',
          payload: { entryId: 'entry-1', data: { title: 'Draft' } },
          timestamp: '2026-01-15T10:00:00.000Z',
        },
        status: 'pending',
        createdAt: '2026-01-15T10:00:00.000Z',
      },
      {
        id: 11,
        envelope: {
          type: 'updateEntry',
          payload: { entryId: 'entry-1', data: { subtitle: 'Hello' }, status: 'published' },
          timestamp: '2026-01-15T10:00:01.000Z',
        },
        status: 'pending',
        createdAt: '2026-01-15T10:00:01.000Z',
      }
    )

    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }],
    })

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    // RESTATED (contract change, reported): coalescing still produces one merged
    // command, now keyed by the merged group's queue rows (10 + 11) rather than
    // by its position in the batch.
    expect(mockedEdenPostForTenant).toHaveBeenCalledWith(
      '/admin/sync/push',
      {
        commands: [
          {
            type: 'updateEntry',
            payload: {
              entryId: 'entry-1',
              data: { title: 'Draft', subtitle: 'Hello' },
              status: 'published',
            },
            timestamp: '2026-01-15T10:00:01.000Z',
            idempotencyKey: expectedKey([10, 11], {
              type: 'updateEntry',
              payload: {
                entryId: 'entry-1',
                data: { title: 'Draft', subtitle: 'Hello' },
                status: 'published',
              },
              timestamp: '2026-01-15T10:00:01.000Z',
            }),
          },
        ],
      },
      null
    )
    expect(mockUpdate).toHaveBeenCalledWith(
      10,
      expect.objectContaining({
        status: 'synced',
      })
    )
    expect(mockUpdate).toHaveBeenCalledWith(
      11,
      expect.objectContaining({
        status: 'synced',
      })
    )
  })

  it('handles failed results correctly', async () => {
    mockCommandQueueItems.push({
      id: 3,
      envelope: { type: 'deleteEntry', payload: { entryId: 'e1' } },
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    })

    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'failed', error: 'Not found' }],
    })

    const result = await pushPendingCommands()

    expect(result.failed).toBe(1)
  })

  it('reverts commands to pending on network error', async () => {
    mockCommandQueueItems.push({
      id: 4,
      envelope: { type: 'createEntry', payload: {} },
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    })

    mockedEdenPostForTenant.mockRejectedValueOnce(new Error('Network error'))

    await expect(pushPendingCommands()).rejects.toThrow('Network error')

    // Verify commands were reverted to pending
    expect(mockUpdate).toHaveBeenCalledWith(4, { status: 'pending' })
  })

  // RESTATED for S1/S2 (contract change, reported): this case used to drain two
  // tenants' queues in a single pass. The queue is now namespaced, so one sync
  // drains the active tenant scope only and addresses the push with the tenant
  // recorded on each command rather than the ambient route.
  it('pushes queued commands using each command tenant context', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'tenant-a')
    mockCommandQueueItems.push(
      {
        id: 20,
        envelope: { type: 'createEntry', payload: { collectionId: 'col-1' } },
        status: 'pending',
        createdAt: '2026-01-15T10:00:00.000Z',
        tenantSlug: 'tenant-a',
      },
      {
        id: 21,
        envelope: { type: 'createEntry', payload: { collectionId: 'col-2' } },
        status: 'pending',
        createdAt: '2026-01-15T10:00:01.000Z',
        tenantSlug: 'tenant-b',
      }
    )

    mockedEdenPostForTenant.mockResolvedValue({
      results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }],
    })

    const result = await pushPendingCommands()

    expect(result.synced).toBe(1)
    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(1)
    // RESTATED (contract change, reported): tenant-a's command is sent with its
    // idempotency key; the address/tenant argument is unchanged.
    expect(mockedEdenPostForTenant).toHaveBeenCalledWith(
      '/admin/sync/push',
      {
        commands: [
          {
            ...mockCommandQueueItems[0].envelope,
            idempotencyKey: expectedKey([20], mockCommandQueueItems[0].envelope),
          },
        ],
      },
      'tenant-a'
    )
    // tenant-b's queued work stays pending for a tenant-b session instead of
    // riding along in tenant-a's batch.
    expect(mockedEdenPostForTenant).not.toHaveBeenCalledWith(
      '/admin/sync/push',
      {
        commands: [mockCommandQueueItems[1].envelope],
      },
      'tenant-b'
    )
    expect(mockCommandQueueItems[1].status).toBe('pending')
  })

  it('replays httpMutation commands as direct HTTP calls', async () => {
    mockCommandQueueItems.push({
      id: 30,
      envelope: {
        type: 'httpMutation',
        payload: { method: 'POST', path: '/admin/webhooks', body: { url: 'https://example.com' } },
        actor: { userId: 'local', source: 'admin' },
        timestamp: '2026-01-15T10:00:00.000Z',
      },
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    })

    mockedEdenPost.mockResolvedValueOnce({ id: 'w1' })

    const result = await pushPendingCommands()

    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/webhooks', {
      url: 'https://example.com',
    })
    expect(mockedEdenPostForTenant).not.toHaveBeenCalled()
    expect(result.synced).toBe(1)
    // RESTATED (E1, contract change, reported): the claim write is unchanged in
    // kind but now also stamps `claimedAt`, the staleness signal the reclaim
    // sweeper needs. Strictly stronger than the previous `{ status }`-only pin:
    // the old shape would still fail this assertion if `claimedAt` were missing.
    expect(mockUpdate).toHaveBeenCalledWith(
      30,
      expect.objectContaining({ status: 'syncing', claimedAt: expect.any(String) })
    )
    expect(mockUpdate).toHaveBeenCalledWith(
      30,
      expect.objectContaining({ status: 'synced' })
    )
  })

  it('replays httpMutation PUT and DELETE commands', async () => {
    mockCommandQueueItems.push(
      {
        id: 31,
        envelope: {
          type: 'httpMutation',
          payload: { method: 'PUT', path: '/admin/webhooks/w1', body: { status: 'disabled' } },
          actor: { userId: 'local', source: 'admin' },
          timestamp: '2026-01-15T10:00:00.000Z',
        },
        status: 'pending',
        createdAt: '2026-01-15T10:00:00.000Z',
      },
      {
        id: 32,
        envelope: {
          type: 'httpMutation',
          payload: { method: 'DELETE', path: '/admin/webhooks/w2' },
          actor: { userId: 'local', source: 'admin' },
          timestamp: '2026-01-15T10:00:01.000Z',
        },
        status: 'pending',
        createdAt: '2026-01-15T10:00:01.000Z',
      }
    )

    mockedEdenPut.mockResolvedValueOnce({ id: 'w1' })
    mockedEdenDelete.mockResolvedValueOnce(undefined)

    const result = await pushPendingCommands()

    expect(mockedEdenPut).toHaveBeenCalledWith('/admin/webhooks/w1', { status: 'disabled' })
    expect(mockedEdenDelete).toHaveBeenCalledWith('/admin/webhooks/w2')
    expect(result.synced).toBe(2)
  })

  it('marks httpMutation as conflicted on 4xx error', async () => {
    mockCommandQueueItems.push({
      id: 33,
      envelope: {
        type: 'httpMutation',
        payload: { method: 'POST', path: '/admin/webhooks', body: {} },
        actor: { userId: 'local', source: 'admin' },
        timestamp: '2026-01-15T10:00:00.000Z',
      },
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    })

    const clientError = new Error('Bad Request')
    ;(clientError as unknown as { status: number }).status = 400
    mockedEdenPost.mockRejectedValueOnce(clientError)

    const result = await pushPendingCommands()

    expect(result.failed).toBe(1)
    expect(mockUpdate).toHaveBeenCalledWith(
      33,
      expect.objectContaining({ status: 'conflicted', error: 'Bad Request' })
    )
  })

  // RESTATED (E3, contract change, reported): the old title was "processes
  // httpMutation commands before regular commands" — a class partition. This
  // fixture's ids happen to be in class order (http=40, regular=41), so every
  // assertion below holds under the new contract too: dispatch follows queue
  // `++id` order, and here that order is http-first. Cross-class order is
  // pinned by sync-replay-order.test.ts.
  it('replays an earlier httpMutation before a later regular command', async () => {
    mockCommandQueueItems.push(
      {
        id: 40,
        envelope: {
          type: 'httpMutation',
          payload: { method: 'POST', path: '/admin/webhooks', body: {} },
          actor: { userId: 'local', source: 'admin' },
          timestamp: '2026-01-15T10:00:00.000Z',
        },
        status: 'pending',
        createdAt: '2026-01-15T10:00:00.000Z',
      },
      {
        id: 41,
        envelope: { type: 'createEntry', payload: { collectionId: 'col-1' } },
        status: 'pending',
        createdAt: '2026-01-15T10:00:01.000Z',
      }
    )

    mockedEdenPost.mockResolvedValueOnce({ id: 'w1' })
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }],
    })

    const result = await pushPendingCommands()

    expect(result.synced).toBe(2)
    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/webhooks', {})
    // RESTATED (contract change, reported): same body as before plus the key
    // derived from queue row 41.
    expect(mockedEdenPostForTenant).toHaveBeenCalledWith(
      '/admin/sync/push',
      {
        commands: [
          {
            type: 'createEntry',
            payload: { collectionId: 'col-1' },
            idempotencyKey: expectedKey([41], {
              type: 'createEntry',
              payload: { collectionId: 'col-1' },
            }),
          },
        ],
      },
      null
    )
  })
})

describe('pushPendingCommands idempotency keys', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCommandQueueItems.length = 0
  })

  function queued(id: number, envelope: Record<string, unknown>) {
    return {
      id,
      envelope,
      status: 'pending',
      createdAt: '2026-01-15T10:00:00.000Z',
    }
  }

  const ok = (count: number) => ({
    results: Array.from({ length: count }, (_unused, index) => ({
      index,
      status: 'success',
      data: { id: `entry-${index}` },
    })),
  })

  it('stamps every outgoing command with a hashed key, never a batch index', async () => {
    mockCommandQueueItems.push(
      queued(200, {
        type: 'createEntry',
        payload: { collectionId: 'c-1' },
        timestamp: '2026-01-15T10:00:00.000Z',
      }),
      queued(201, {
        type: 'deleteEntry',
        payload: { entryId: 'e-9' },
        timestamp: '2026-01-15T10:00:01.000Z',
      }),
      queued(202, {
        type: 'publishNow',
        payload: { entryId: 'e-9' },
        timestamp: '2026-01-15T10:00:02.000Z',
      })
    )
    mockedEdenPostForTenant.mockResolvedValueOnce(ok(3))

    await pushPendingCommands()

    const commands = pushedCommands(0)
    expect(commands).toHaveLength(3)
    for (const command of commands) {
      // An index-derived key (`<batch key>:0`, `:1`, ...) has a one-character
      // tail, so this shape check fails the moment position leaks back in.
      expect(command.idempotencyKey).toMatch(/^sync:[0-9a-f]{8,}:[0-9a-f]{8,}$/)
    }
    expect(new Set(pushedKeys(0)).size).toBe(3)
  })

  it('keeps every key unchanged when an earlier command drops off the queue', async () => {
    mockCommandQueueItems.push(
      queued(300, {
        type: 'createEntry',
        payload: { collectionId: 'c-a' },
        timestamp: '2026-01-15T10:00:00.000Z',
      }),
      queued(301, {
        type: 'updateEntry',
        payload: { entryId: 'e-1', data: { title: 'B' } },
        timestamp: '2026-01-15T10:00:01.000Z',
      }),
      queued(302, {
        type: 'deleteEntry',
        payload: { entryId: 'e-2' },
        timestamp: '2026-01-15T10:00:02.000Z',
      })
    )

    // Push 1 dies in transit: nothing was retired, everything is still pending.
    mockedEdenPostForTenant.mockRejectedValueOnce(new TypeError('response lost'))
    await expect(pushPendingCommands()).rejects.toThrow('response lost')
    const firstKeys = pushedKeys(0)
    expect(firstKeys).toHaveLength(3)

    // The operator discards the oldest command, so the two survivors are now at
    // indexes 0 and 1 instead of 1 and 2.
    mockCommandQueueItems.splice(0, 1)
    mockedEdenPostForTenant.mockResolvedValueOnce(ok(2))
    await pushPendingCommands()

    const secondKeys = pushedKeys(1)
    expect(secondKeys).toHaveLength(2)
    expect(secondKeys[0]).toBe(firstKeys[1])
    expect(secondKeys[1]).toBe(firstKeys[2])
    expect(secondKeys[0]).not.toBe(firstKeys[0])
  })

  it('re-sends the identical key for a compacted group after a lost response', async () => {
    mockCommandQueueItems.push(
      queued(310, {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { title: 'Draft' } },
        timestamp: '2026-01-15T10:00:00.000Z',
      }),
      queued(311, {
        type: 'updateEntry',
        payload: { entryId: 'entry-1', data: { subtitle: 'Hello' } },
        timestamp: '2026-01-15T10:00:01.000Z',
      })
    )

    mockedEdenPostForTenant.mockRejectedValueOnce(new Error('response lost'))
    await expect(pushPendingCommands()).rejects.toThrow('response lost')
    expect(pushedCommands(0)).toHaveLength(1)
    const firstKey = pushedKeys(0)[0]

    mockedEdenPostForTenant.mockResolvedValueOnce(ok(1))
    await pushPendingCommands()

    expect(pushedKeys(1)).toEqual([firstKey])
    expect(mockCommandQueueItems[0].status).toBe('synced')
    expect(mockCommandQueueItems[1].status).toBe('synced')
  })

  it('does not let two identically worded commands queued twice share a key', async () => {
    // Byte-identical envelopes: only the persisted row identity separates them,
    // and a shared key would silently drop the second create on the server.
    const envelope = {
      type: 'createEntry',
      payload: { collectionId: 'c-1', data: { title: 'Same' } },
      timestamp: '2026-01-15T10:00:00.000Z',
    }
    mockCommandQueueItems.push(queued(320, envelope), queued(321, { ...envelope }))
    mockedEdenPostForTenant.mockResolvedValueOnce(ok(2))

    await pushPendingCommands()

    expect(pushedCommands(0)).toHaveLength(2)
    expect(pushedKeys(0)[0]).not.toBe(pushedKeys(0)[1])
  })

  it('retires a replayed failure out of the queue, visibly, instead of re-pushing it', async () => {
    mockCommandQueueItems.push(
      queued(400, {
        type: 'deleteEntry',
        payload: { entryId: 'e-4' },
        timestamp: '2026-01-15T10:00:00.000Z',
      })
    )
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'failed',
          replayed: true,
          error: { code: 'NOT_FOUND', message: 'Entry does not exist' },
        },
      ],
    })

    const summary = await pushPendingCommands()

    // RESTATED (E2, contract change, reported): this used to mark the row
    // `synced` and count it as applied — a definitively-failed command that no
    // UI could surface, because the error sat on a row the conflicts page
    // never lists. The terminal outcome is unchanged (the row leaves the
    // auto-replayed `pending` set and is never re-pushed); the classification
    // moves to `conflicted`, the one visible terminal bucket in this file.
    expect(mockCommandQueueItems[0].status).toBe('conflicted')
    expect(mockCommandQueueItems[0].error).toBe('Entry does not exist')
    expect(summary).toEqual({ synced: 0, conflicted: 1, failed: 0 })

    mockedEdenPostForTenant.mockClear()
    const retry = await pushPendingCommands()
    expect(mockedEdenPostForTenant).not.toHaveBeenCalled()
    expect(retry).toEqual({ synced: 0, conflicted: 0, failed: 0 })
  })

  it('retires a replayed success exactly like a freshly applied one', async () => {
    mockCommandQueueItems.push(
      queued(410, {
        type: 'createEntry',
        payload: { collectionId: 'c-1' },
        timestamp: '2026-01-15T10:00:00.000Z',
      })
    )
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'success', replayed: true, data: { id: 'entry-1' } }],
    })

    const summary = await pushPendingCommands()

    expect(summary.synced).toBe(1)
    expect(mockCommandQueueItems[0].status).toBe('synced')
  })

  it('keeps a replayed conflict in the conflict inbox for the operator', async () => {
    mockCommandQueueItems.push(
      queued(420, {
        type: 'updateEntry',
        payload: { entryId: 'e-1', data: { title: 'Mine' } },
        timestamp: '2026-01-15T10:00:00.000Z',
      })
    )
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [
        {
          index: 0,
          status: 'conflict',
          replayed: true,
          error: { code: 'VERSION_CONFLICT', message: 'Version mismatch' },
          serverState: { entry: { id: 'e-1' }, version: 5, conflictingFields: ['title'] },
        },
      ],
    })

    const summary = await pushPendingCommands()

    // Retiring this would discard the operator's edit on a cached verdict they
    // have never seen; it stays resolvable, and an override re-keys the command.
    expect(summary.conflicted).toBe(1)
    expect(mockCommandQueueItems[0].status).toBe('conflicted')
    expect(mockCommandQueueItems[0].serverState).toEqual({
      entry: { id: 'e-1' },
      version: 5,
      conflictingFields: ['title'],
    })
  })

  it('leaves a non-replayed failure in the conflict inbox (older API shape)', async () => {
    mockCommandQueueItems.push(
      queued(430, {
        type: 'deleteEntry',
        payload: { entryId: 'e-5' },
        timestamp: '2026-01-15T10:00:00.000Z',
      })
    )
    // An API build that predates `replayed` never sets the field.
    mockedEdenPostForTenant.mockResolvedValueOnce({
      results: [{ index: 0, status: 'failed', error: 'Not found' }],
    })

    const summary = await pushPendingCommands()

    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 1 })
    expect(mockCommandQueueItems[0].status).toBe('conflicted')
    expect(mockCommandQueueItems[0].error).toBe('Not found')
  })

  it('sends the key even when the response is missing for a command', async () => {
    mockCommandQueueItems.push(
      queued(440, {
        type: 'publishNow',
        payload: { entryId: 'e-7' },
        timestamp: '2026-01-15T10:00:00.000Z',
      })
    )
    mockedEdenPostForTenant.mockResolvedValueOnce({ results: [] })

    const summary = await pushPendingCommands()

    expect(pushedCommands(0)[0].idempotencyKey).toMatch(/^sync:[0-9a-f]{8,}:[0-9a-f]{8,}$/)
    expect(summary.failed).toBe(1)
    expect(mockCommandQueueItems[0].status).toBe('conflicted')
  })
})

describe('pullChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSyncStateGet.mockResolvedValue({ cursor: 0 })
  })

  it('fetches changes from server and applies them', async () => {
    mockedEdenGet.mockResolvedValueOnce({
      changes: [
        {
          sequence: 1,
          id: 'cl-1',
          entityType: 'entry',
          entityId: 'entry-1',
          commandId: 'cmd-1',
          changeType: 'create',
          payload: { id: 'entry-1', title: 'New Entry' },
          timestamp: '2026-01-15T10:00:00.000Z',
        },
      ],
      cursor: 1,
      hasMore: false,
    })

    const result = await pullChanges()

    expect(result.changesApplied).toBe(1)
    expect(result.newCursor).toBe(1)
    expect(mockedEdenGet).toHaveBeenCalledWith('/admin/sync/pull?cursor=0&limit=100')
    expect(mockBulkPut).toHaveBeenCalledWith([{ id: 'entry-1', title: 'New Entry' }])
  })

  it('applies collection changes', async () => {
    mockedEdenGet.mockResolvedValueOnce({
      changes: [
        {
          sequence: 1,
          id: 'cl-1',
          entityType: 'collection',
          entityId: 'col-1',
          commandId: 'cmd-1',
          changeType: 'update',
          payload: { id: 'col-1', name: 'Updated' },
          timestamp: '2026-01-15T10:00:00.000Z',
        },
      ],
      cursor: 1,
      hasMore: false,
    })

    await pullChanges()

    expect(mockBulkPut).toHaveBeenCalledWith([{ id: 'col-1', name: 'Updated' }])
  })

  it('handles delete changes', async () => {
    mockedEdenGet.mockResolvedValueOnce({
      changes: [
        {
          sequence: 1,
          id: 'cl-1',
          entityType: 'entry',
          entityId: 'entry-1',
          commandId: 'cmd-1',
          changeType: 'delete',
          payload: {},
          timestamp: '2026-01-15T10:00:00.000Z',
        },
      ],
      cursor: 1,
      hasMore: false,
    })

    await pullChanges()

    expect(mockBulkDelete).toHaveBeenCalledWith(['entry-1'])
  })

  it('returns zero changes when server has none', async () => {
    mockedEdenGet.mockResolvedValueOnce({
      changes: [],
      cursor: 0,
      hasMore: false,
    })

    const result = await pullChanges()

    expect(result.changesApplied).toBe(0)
    expect(result.newCursor).toBe(0)
  })

  it('paginates when hasMore is true', async () => {
    mockedEdenGet
      .mockResolvedValueOnce({
        changes: [
          {
            sequence: 1,
            id: 'cl-1',
            entityType: 'entry',
            entityId: 'e-1',
            commandId: 'cmd-1',
            changeType: 'create',
            payload: { id: 'e-1' },
            timestamp: '2026-01-15T10:00:00.000Z',
          },
        ],
        cursor: 1,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        changes: [
          {
            sequence: 2,
            id: 'cl-2',
            entityType: 'entry',
            entityId: 'e-2',
            commandId: 'cmd-2',
            changeType: 'create',
            payload: { id: 'e-2' },
            timestamp: '2026-01-15T10:00:01.000Z',
          },
        ],
        cursor: 2,
        hasMore: false,
      })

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
    // Push: no pending commands
    // Pull: no server changes
    mockedEdenGet.mockResolvedValueOnce({ changes: [], cursor: 0, hasMore: false })

    const result = await sync()

    expect(result.push).toEqual({ synced: 0, conflicted: 0, failed: 0 })
    expect(result.pull).toEqual({ changesApplied: 0, newCursor: 0 })
  })
})
