import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

/**
 * E3 — cross-class replay order must follow the queue (`++id`), not command
 * class.
 *
 * The old engine replayed ALL `httpMutation` rows before ALL regular commands.
 * The canonical breakage: enqueue an `updateEntry` (regular, id 10), then a
 * delete issued through `useOfflineMutation` (httpMutation, id 11), then a
 * further update (id 12). Old order: UPDATE+UPDATE batched and pushed AFTER
 * the DELETE — or in the two-command case, the DELETE lands first and the
 * surviving UPDATE resurrects the entry / 404s into a conflict. The fix is a
 * single id-ordered pass that cuts a regular batch at every httpMutation
 * boundary — not a phase swap, which would invert the same bug.
 */
type FakeRow = {
  id: number
  envelope: Record<string, unknown>
  status: string
  createdAt: string
  tenantSlug?: string | null
  syncedAt?: string
  error?: string
  serverState?: Record<string, unknown>
  claimedAt?: string
  concurrentRetries?: number
}

const rows: FakeRow[] = []
const calls: string[] = []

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

vi.mock('./local-db', async () => {
  const actual = await import('./local-db?orderReal')

  const commandQueue = {
    where(key: string | Record<string, unknown>) {
      if (typeof key === 'string') {
        return {
          equals: (pair: [string, string]) => ({
            toArray: async () =>
              rows
                .filter((row) => (row.tenantSlug ?? null) === pair[0] && row.status === pair[1])
                .map((row) => ({ ...row })),
            count: async () =>
              rows.filter((row) => (row.tenantSlug ?? null) === pair[0] && row.status === pair[1])
                .length,
          }),
        }
      }
      return {
        modify: async (changes: Record<string, unknown>) => {
          const targets = rows.filter((row) =>
            Object.entries(key).every(([column, value]) => row[column as keyof FakeRow] === value)
          )
          for (const row of targets) Object.assign(row, changes)
          return targets.length
        },
      }
    },
    update: async (id: number, changes: Partial<FakeRow>) => {
      const row = rows.find((item) => item.id === id)
      if (!row) return 0
      Object.assign(row, changes)
      return 1
    },
    get: async (id: number) => {
      const found = rows.find((item) => item.id === id)
      return found ? { ...found } : undefined
    },
    toArray: async () => rows.map((row) => ({ ...row })),
  }

  return {
    ...actual,
    db: {
      commandQueue,
      collections: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      entries: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      relations: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      schemaSnapshots: { bulkPut: vi.fn(), bulkDelete: vi.fn(), count: async () => 0 },
      syncState: { get: async () => ({ cursor: 0 }), put: async () => undefined },
      transaction: async (_mode: string, _tables: unknown, fn: () => Promise<void>) => {
        await fn()
      },
    },
  }
})

const { pushPendingCommands } = await import(`./sync-engine?order=${Date.now()}`)

function regularUpdate(id: number, entryId: string, title: string): FakeRow {
  return {
    id,
    envelope: {
      type: 'updateEntry',
      payload: { entryId, data: { title } },
      timestamp: `2026-01-15T10:00:0${id}.000Z`,
    },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug: 'tenant-a',
  }
}

function httpMutation(
  id: number,
  method: 'POST' | 'PUT' | 'DELETE',
  path: string
): FakeRow {
  return {
    id,
    envelope: {
      type: 'httpMutation',
      payload: { method, path, body: method === 'DELETE' ? undefined : {} },
      actor: { userId: 'local', source: 'admin' },
      timestamp: '2026-01-15T10:00:00.000Z',
    },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug: 'tenant-a',
  }
}

describe('cross-class replay order (queue `++id` order)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rows.length = 0
    calls.length = 0
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'tenant-a')

    mockedEdenPost.mockImplementation(async (path: string) => {
      calls.push(`http:POST ${path}`)
      return { id: 'w-1' }
    })
    mockedEdenPut.mockImplementation(async (path: string) => {
      calls.push(`http:PUT ${path}`)
      return { id: 'w-1' }
    })
    mockedEdenDelete.mockImplementation(async (path: string) => {
      calls.push(`http:DELETE ${path}`)
      return undefined
    })
    mockedEdenPostForTenant.mockImplementation(
      async (_path: string, body: { commands: Array<Record<string, unknown>> }) => {
        for (const command of body.commands) {
          const payload = (command.payload ?? {}) as Record<string, unknown>
          calls.push(`regular:${String(payload.entryId ?? command.type)}`)
        }
        return {
          results: body.commands.map((_command, index) => ({
            index,
            status: 'success',
            data: { id: 'entry-1' },
          })),
        }
      }
    )
  })

  it('replays update, then httpMutation delete, then a later update in queue order', async () => {
    rows.push(regularUpdate(10, 'e1', 'first'), httpMutation(11, 'DELETE', '/admin/entries/e1'), regularUpdate(12, 'e1', 'second'))

    const summary = await pushPendingCommands()

    // Queue order UPDATE(10) DELETE(11) UPDATE(12) must dispatch in exactly
    // that order. The old engine sent both updates in one batch AFTER... no —
    // BEFORE the delete, so the surviving UPDATE ran on a row the DELETE had
    // already removed (resurrection or 404-into-conflict).
    expect(calls).toEqual(['regular:e1', 'http:DELETE /admin/entries/e1', 'regular:e1'])
    // The regular run is CUT at the httpMutation boundary: two separate pushes.
    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(2)
    expect(summary.synced).toBe(3)
    expect(rows.every((row) => row.status === 'synced')).toBe(true)
  })

  it('replays an earlier httpMutation before a later regular command', async () => {
    rows.push(httpMutation(20, 'POST', '/admin/webhooks'), regularUpdate(21, 'e9', 'later'))

    await pushPendingCommands()

    expect(calls).toEqual(['http:POST /admin/webhooks', 'regular:e9'])
  })

  it('still coalesces consecutive regular updates that share an entry', async () => {
    rows.push(regularUpdate(30, 'e7', 'a'), regularUpdate(31, 'e7', 'b'))

    const summary = await pushPendingCommands()

    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(1)
    expect(calls).toEqual(['regular:e7'])
    expect(summary.synced).toBe(2)
  })

  it('a retryable httpMutation failure stops the pass without touching later segments', async () => {
    rows.push(
      regularUpdate(40, 'e1', 'ok'),
      httpMutation(41, 'POST', '/admin/webhooks'),
      regularUpdate(42, 'e2', 'never this cycle')
    )
    mockedEdenPost.mockRejectedValueOnce(
      Object.assign(new Error('network down'), { status: 503 })
    )

    await expect(pushPendingCommands()).rejects.toThrow('network down')

    // Segment before the failure completed; the failing row is back to pending
    // for the next cycle; the later segment was never claimed or sent.
    expect(rows.find((row) => row.id === 40)?.status).toBe('synced')
    expect(rows.find((row) => row.id === 41)?.status).toBe('pending')
    expect(rows.find((row) => row.id === 42)?.status).toBe('pending')
    expect(calls.filter((call) => call === 'regular:e2')).toHaveLength(0)
  })
})
