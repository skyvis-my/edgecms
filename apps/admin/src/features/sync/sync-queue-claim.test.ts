import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

/**
 * Two "tabs", one shared command queue.
 *
 * `./local-db` is mocked once per test file, so every module instance imported
 * below — including the two separately-bypassed copies of `sync-engine` — reads
 * and writes the *same* `rows` array. That is the whole point of the file: it
 * reproduces two admin tabs draining one IndexedDB database concurrently.
 *
 * The fake models the one IndexedDB guarantee the claim depends on: a
 * `where({ id, status }).modify({...})` read-modify-write is atomic, so exactly
 * one concurrent caller can move a given row off `pending`. It is deliberately
 * *not* relaxed into "always returns 1"; every dispatch-count assertion below
 * fails against the unconditional `update()` the engine used before this fix.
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
}

const rows: FakeRow[] = []

function clone(row: FakeRow): FakeRow {
  return { ...row }
}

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

/** Records every status write that reached the queue, so clobbering is visible. */
const statusWrites: Array<{ id: number; status: unknown; via: 'claim' | 'update' }> = []

vi.mock('./local-db', async () => {
  const actual = await import('./local-db?claimReal')

  const commandQueue = {
    where(key: string | Record<string, unknown>) {
      if (typeof key === 'string') {
        // Compound index read: `where('[tenantSlug+status]').equals([scope, s])`.
        return {
          equals: (pair: [string, string]) => ({
            toArray: async () =>
              rows
                .filter((row) => (row.tenantSlug ?? null) === pair[0] && row.status === pair[1])
                .map(clone),
            count: async () =>
              rows.filter((row) => (row.tenantSlug ?? null) === pair[0] && row.status === pair[1])
                .length,
          }),
        }
      }

      // Equality form over indexed columns, with an atomic conditional modify.
      return {
        modify: async (changes: Record<string, unknown>) => {
          const targets = rows.filter((row) =>
            Object.entries(key).every(([column, value]) => row[column as keyof FakeRow] === value)
          )
          for (const row of targets) {
            Object.assign(row, changes)
            statusWrites.push({
              id: row.id,
              status: changes.status,
              via: 'claim',
            })
          }
          return targets.length
        },
      }
    },
    update: async (id: number, changes: Partial<FakeRow>) => {
      const row = rows.find((item) => item.id === id)
      if (!row) return 0
      Object.assign(row, changes)
      if (changes.status !== undefined) statusWrites.push({ id, status: changes.status, via: 'update' })
      return 1
    },
    add: async (record: Omit<FakeRow, 'id'>) => {
      const id = rows.reduce((max, row) => Math.max(max, row.id), 0) + 1
      rows.push({ ...record, id })
      return id
    },
    get: async (id: number) => rows.find((row) => row.id === id),
    delete: async (id: number) => {
      const index = rows.findIndex((row) => row.id === id)
      if (index >= 0) rows.splice(index, 1)
    },
    count: async () => rows.length,
    toArray: async () => rows.map(clone),
  }

  return {
    ...actual,
    db: {
      commandQueue,
      collections: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      entries: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      relations: { bulkPut: vi.fn(), bulkDelete: vi.fn(), put: vi.fn(), delete: vi.fn() },
      schemaSnapshots: { bulkPut: vi.fn(), bulkDelete: vi.fn(), count: async () => 0 },
      syncState: {
        get: async () => ({ cursor: 0 }),
        put: async () => undefined,
      },
      transaction: async (_mode: string, _tables: unknown, fn: () => Promise<void>) => {
        await fn()
      },
    },
  }
})

const { pushPendingCommands: pushFromTabA } = await import(`./sync-engine?tabA=${Date.now()}`)
const { pushPendingCommands: pushFromTabB } = await import(`./sync-engine?tabB=${Date.now()}`)

function queueHttpMutation(id: number, tenantSlug = 'tenant-a'): void {
  rows.push({
    id,
    envelope: {
      type: 'httpMutation',
      payload: { method: 'POST', path: '/admin/webhooks', body: { url: 'https://x.test' } },
    },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug,
  })
}

function queueRegularCommand(id: number, tenantSlug = 'tenant-a'): void {
  rows.push({
    id,
    envelope: { type: 'createEntry', payload: { collectionId: 'col-1', title: `e${id}` } },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug,
  })
}

describe('command queue cross-tab claim', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rows.length = 0
    statusWrites.length = 0
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'tenant-a')

    // Resolve on a later macrotask so the second tab reaches its claim while the
    // first tab is still awaiting the network — the interleaving that matters.
    mockedEdenPost.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { ok: true }
    })
    mockedEdenPostForTenant.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }] }
    })
  })

  it('dispatches a queued httpMutation exactly once when two tabs flush concurrently', async () => {
    queueHttpMutation(1)

    const [summaryA, summaryB] = await Promise.all([pushFromTabA(), pushFromTabB()])

    expect(mockedEdenPost).toHaveBeenCalledTimes(1)
    expect(mockedEdenPost).toHaveBeenCalledWith('/admin/webhooks', { url: 'https://x.test' })
    expect(rows.find((row) => row.id === 1)?.status).toBe('synced')

    // The losing tab reports nothing alarming and does not double-count.
    expect(summaryA.synced + summaryB.synced).toBe(1)
    expect(summaryA.conflicted + summaryB.conflicted).toBe(0)
    expect(summaryA.failed + summaryB.failed).toBe(0)
  })

  it('leaves a row the other tab claimed untouched by the losing tab', async () => {
    queueHttpMutation(1)

    await Promise.all([pushFromTabA(), pushFromTabB()])

    // One claim write total: the row is never flipped to `syncing` twice, and the
    // loser writes no status at all for it.
    const claimWrites = statusWrites.filter((write) => write.id === 1 && write.status === 'syncing')
    expect(claimWrites).toHaveLength(1)
  })

  it('pushes a regular command once when two tabs flush concurrently', async () => {
    queueRegularCommand(2)

    await Promise.all([pushFromTabA(), pushFromTabB()])

    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(1)
    expect(rows.find((row) => row.id === 2)?.status).toBe('synced')
  })

  it('still dispatches a pending row when only one tab flushes', async () => {
    queueHttpMutation(3)

    const summary = await pushFromTabA()

    expect(mockedEdenPost).toHaveBeenCalledTimes(1)
    expect(summary.synced).toBe(1)
    expect(rows.find((row) => row.id === 3)?.status).toBe('synced')
  })

  it('does not steal a row another tab already holds in `syncing`', async () => {
    // Tab A is mid-flight (row already claimed); tab B starts a fresh cycle.
    rows.push({
      id: 4,
      envelope: {
        type: 'httpMutation',
        payload: { method: 'POST', path: '/admin/webhooks', body: {} },
      },
      status: 'syncing',
      createdAt: '2026-01-15T10:00:00.000Z',
      tenantSlug: 'tenant-a',
    })
    queueHttpMutation(5)

    const summary = await pushFromTabB()

    expect(mockedEdenPost).toHaveBeenCalledTimes(1)
    expect(rows.find((row) => row.id === 4)?.status).toBe('syncing')
    expect(rows.find((row) => row.id === 5)?.status).toBe('synced')
    expect(summary.synced).toBe(1)
  })
})
