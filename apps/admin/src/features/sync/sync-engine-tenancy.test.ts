import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { CommandEnvelope } from '@/features/commands/command-builder'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'
import { UNASSIGNED_TENANT_SCOPE } from './local-db'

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

type MockQueueItem = {
  id: number
  envelope: Record<string, unknown>
  status: string
  createdAt: string
  tenantSlug?: string | null
}

const mockCommandQueueItems: MockQueueItem[] = []
const mockUpdate = vi.fn()
const mockPut = vi.fn().mockResolvedValue(undefined)
const mockSyncStateGet = vi.fn()

vi.mock('./local-db', async () => {
  const actual = await import('./local-db?real')
  return {
    ...actual,
    db: {
      commandQueue: {
        // Deliberately scope-blind: every pending record comes back whatever
        // index range was asked for, so a passing assertion proves the *engine*
        // drops foreign-tenant work rather than the index doing it for it.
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
        update: (...args: unknown[]) => {
          mockUpdate(...args)
          const [id, changes] = args as [number, Partial<MockQueueItem>]
          const item = mockCommandQueueItems.find((i) => i.id === id)
          if (item) Object.assign(item, changes)
          return Promise.resolve(1)
        },
      },
      collections: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      entries: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      relations: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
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

const { buildPushIdempotencyKey, pullChanges, pushPendingCommands } = await import(
  `./sync-engine?tenancy=${Date.now()}`
)

function httpMutation(id: number, tenantSlug: string | null, path: string): MockQueueItem {
  return {
    id,
    envelope: {
      type: 'httpMutation',
      payload: { method: 'POST', path, body: { title: `from-${tenantSlug ?? 'global'}` } },
      actor: { userId: 'local', source: 'admin' },
      timestamp: '2026-01-15T10:00:00.000Z',
    },
    tenantSlug,
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
  }
}

function regularCommand(id: number, tenantSlug: string | null): MockQueueItem {
  return {
    id,
    envelope: { type: 'createEntry', payload: { collectionId: `col-${tenantSlug ?? 'global'}` } },
    tenantSlug,
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
  }
}

describe('pushPendingCommands tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCommandQueueItems.length = 0
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    mockSyncStateGet.mockResolvedValue({ cursor: 0 })
  })

  it('does not replay an httpMutation queued under another tenant', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')
    mockCommandQueueItems.push(
      httpMutation(1, 'acme', '/admin/entries'),
      httpMutation(2, 'beta', '/admin/webhooks')
    )
    mockedEdenPost.mockResolvedValue({ id: 'w-1' })

    const summary = await pushPendingCommands()

    // The acme mutation was recorded while acting as acme. Replaying it while
    // the console is scoped to beta sends it to /tenants/beta/admin/entries,
    // writing acme's payload into beta.
    expect(mockedEdenPost).toHaveBeenCalledTimes(1)
    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/webhooks', { title: 'from-beta' })
    expect(mockedEdenPost).not.toHaveBeenCalledWith('/admin/entries', { title: 'from-acme' })
    expect(summary.synced).toBe(1)
    expect(mockCommandQueueItems[0].status).toBe('pending')
  })

  it('replays an httpMutation queued under the active tenant', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    mockCommandQueueItems.push(httpMutation(1, 'acme', '/admin/entries'))
    mockedEdenPost.mockResolvedValue({ id: 'e-1' })

    const summary = await pushPendingCommands()

    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/entries', { title: 'from-acme' })
    expect(summary.synced).toBe(1)
    expect(mockCommandQueueItems[0].status).toBe('synced')
  })

  it('replays PUT and DELETE queue items under the active tenant only', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    mockCommandQueueItems.push(
      {
        ...httpMutation(1, 'acme', '/admin/entries/e-1'),
        envelope: {
          type: 'httpMutation',
          payload: { method: 'PUT', path: '/admin/entries/e-1', body: { title: 'mine' } },
        },
      },
      {
        ...httpMutation(2, 'beta', '/admin/entries/e-2'),
        envelope: {
          type: 'httpMutation',
          payload: { method: 'DELETE', path: '/admin/entries/e-2' },
        },
      }
    )
    mockedEdenPut.mockResolvedValue({ id: 'e-1' })
    mockedEdenDelete.mockResolvedValue(undefined)

    await pushPendingCommands()

    expect(mockedEdenPut).toHaveBeenCalledWith('/admin/entries/e-1', { title: 'mine' })
    expect(mockedEdenDelete).not.toHaveBeenCalled()
  })

  it('never replays legacy commands that have no provable tenant scope', async () => {
    // No active tenant: the global scope is active, but an unscoped record
    // cannot be proven to belong to it, so it must stay queued.
    mockCommandQueueItems.push(httpMutation(1, UNASSIGNED_TENANT_SCOPE, '/admin/entries'))
    mockedEdenPost.mockResolvedValue({ id: 'e-1' })

    const summary = await pushPendingCommands()

    expect(mockedEdenPost).not.toHaveBeenCalled()
    expect(mockedEdenPostForTenant).not.toHaveBeenCalled()
    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 0 })
    expect(mockCommandQueueItems[0].status).toBe('pending')
  })

  it('does not push another tenant regular commands while a different tenant is active', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    mockCommandQueueItems.push(regularCommand(1, 'beta'), regularCommand(2, 'acme'))
    mockedEdenPostForTenant.mockResolvedValue({
      results: [{ index: 0, status: 'success', data: { id: 'entry-2' } }],
    })

    await pushPendingCommands()

    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(1)
    // RESTATED (contract change, reported): acme's command now carries a
    // per-command idempotency key derived from its own queue row (2), not from
    // its position in the batch — beta's row 1 was never sent.
    expect(mockedEdenPostForTenant).toHaveBeenCalledWith(
      '/admin/sync/push',
      {
        commands: [
          {
            ...mockCommandQueueItems[1].envelope,
            idempotencyKey: buildPushIdempotencyKey(
              [2],
              mockCommandQueueItems[1].envelope as unknown as CommandEnvelope
            ),
          },
        ],
      },
      'acme'
    )
    // The key must not be built from another tenant's rows: a shared
    // `processed_commands` slot would let acme's replay retire beta's command.
    const acmeEnvelope = mockCommandQueueItems[1].envelope as unknown as CommandEnvelope
    expect(buildPushIdempotencyKey([2], acmeEnvelope)).not.toBe(
      buildPushIdempotencyKey([1], acmeEnvelope)
    )
    expect(buildPushIdempotencyKey([2], acmeEnvelope)).not.toBe(
      buildPushIdempotencyKey([1, 2], acmeEnvelope)
    )
    expect(mockCommandQueueItems[0].status).toBe('pending')
  })
})

describe('pullChanges tenant-scoped cursor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
    mockPut.mockResolvedValue(undefined)
  })

  function pullResponse(cursor: number) {
    return { changes: [], cursor, hasMore: false }
  }

  it('reads and writes the cursor under the active tenant key', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    mockSyncStateGet.mockResolvedValue({ cursor: 7 })
    mockedEdenGet.mockResolvedValue(pullResponse(9))

    const summary = await pullChanges()

    expect(mockSyncStateGet).toHaveBeenCalledWith('tenant:acme')
    expect(mockSyncStateGet).not.toHaveBeenCalledWith('global')
    // acme cursor started at 7, so the request must resume there.
    expect(mockedEdenGet).toHaveBeenCalledWith('/admin/sync/pull?cursor=7&limit=100')
    expect(summary.newCursor).toBe(9)
    expect(mockPut).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tenant:acme', cursor: 9 })
    )
  })

  it('keeps each tenant cursor independent', async () => {
    // acme already reached cursor 7; beta has never synced.
    mockSyncStateGet.mockImplementation((id: string) =>
      Promise.resolve(id === 'tenant:acme' ? { cursor: 7 } : undefined)
    )
    mockedEdenGet.mockResolvedValue(pullResponse(1))

    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'beta')
    await pullChanges()

    expect(mockSyncStateGet).toHaveBeenCalledWith('tenant:beta')
    expect(mockedEdenGet).toHaveBeenCalledWith('/admin/sync/pull?cursor=0&limit=100')
    expect(mockPut).toHaveBeenCalledWith(expect.objectContaining({ id: 'tenant:beta', cursor: 1 }))
  })

  it('keeps the global cursor key for the unscoped (super-admin) view', async () => {
    mockSyncStateGet.mockResolvedValue({ cursor: 0 })
    mockedEdenGet.mockResolvedValue(pullResponse(3))

    await pullChanges()

    expect(mockSyncStateGet).toHaveBeenCalledWith('global')
    expect(mockPut).toHaveBeenCalledWith(expect.objectContaining({ id: 'global', cursor: 3 }))
  })
})
