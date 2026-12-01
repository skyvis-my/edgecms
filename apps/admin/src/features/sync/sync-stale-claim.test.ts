import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

/**
 * E1 — abandoned `syncing` claims must be reclaimed, but only once they are
 * provably stale.
 *
 * A tab that crashes, is killed on mobile, or whose fetch hangs forever leaves
 * rows in `status: 'syncing'`, which no reader on the old code path ever
 * returned: `listPendingCommandsInScope` reads only `pending` and `sync-store`
 * counts only `pending`/`conflicted`, so the queued edit vanished silently and
 * the badge read 0. Recovery is TIME-based on the claim stamp: a fresh
 * `syncing` row belongs to a live cycle in another tab and must never be
 * stolen (the anti-clobber invariant pinned by `sync-queue-claim.test.ts:220`).
 *
 * The contract values are pinned numerically here: the reclaim bound is
 * STALE_CLAIM_MAX_AGE_MS = 5 min and every outgoing mutation request is
 * capped at MUTATION_REQUEST_TIMEOUT_MS = 30 s (see sync-engine.ts for the
 * arithmetic).
 */
const STALE_CLAIM_MAX_AGE_MS = 5 * 60_000
const MUTATION_REQUEST_TIMEOUT_MS = 30_000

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
const claimWrites: Array<{ id: number; changes: Record<string, unknown> }> = []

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
  const actual = await import('./local-db?staleClaimReal')

  const commandQueue = {
    where(key: string | Record<string, unknown>) {
      if (typeof key === 'string') {
        return {
          equals: (pair: [string, string]) => ({
            toArray: async () =>
              rows
                .filter((row) => (row.tenantSlug ?? null) === pair[0] && row.status === pair[1])
                .map((row) => ({ ...row }))
                .slice(),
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
          for (const row of targets) {
            Object.assign(row, changes)
            claimWrites.push({ id: row.id, changes: { ...changes } })
          }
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
      const row = rows.find((item) => item.id === id)
      return row ? { ...row } : undefined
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

const { pushPendingCommands } = await import(`./sync-engine?staleClaim=${Date.now()}`)

function row(id: number): FakeRow | undefined {
  return rows.find((item) => item.id === id)
}

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString()
}

function httpMutationRow(
  id: number,
  overrides: Partial<FakeRow> = {}
): FakeRow {
  return {
    id,
    envelope: {
      type: 'httpMutation',
      payload: { method: 'POST', path: '/admin/webhooks', body: { url: 'https://x.test' } },
      actor: { userId: 'local', source: 'admin' },
      timestamp: '2026-01-15T10:00:00.000Z',
    },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug: 'tenant-a',
    ...overrides,
  }
}

function regularRow(id: number, overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    id,
    envelope: { type: 'createEntry', payload: { collectionId: 'col-1' } },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug: 'tenant-a',
    ...overrides,
  }
}

describe('abandoned `syncing` claim recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rows.length = 0
    claimWrites.length = 0
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'tenant-a')
    mockedEdenPost.mockResolvedValue({ id: 'w-1' })
    mockedEdenPostForTenant.mockResolvedValue({
      results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reclaims a stale abandoned httpMutation `syncing` row and replays it in the same cycle', async () => {
    // A tab crashed after claiming this row: older than the reclaim bound.
    rows.push(httpMutationRow(1, { status: 'syncing', claimedAt: isoAgo(STALE_CLAIM_MAX_AGE_MS + 60_000) }))

    const summary = await pushPendingCommands()

    expect(mockedEdenPost).toHaveBeenCalledTimes(1)
    expect(row(1)?.status).toBe('synced')
    expect(summary.synced).toBe(1)
  })

  it('reclaims a stale abandoned regular `syncing` row', async () => {
    rows.push(regularRow(2, { status: 'syncing', claimedAt: isoAgo(STALE_CLAIM_MAX_AGE_MS + 60_000) }))

    const summary = await pushPendingCommands()

    expect(mockedEdenPostForTenant).toHaveBeenCalledTimes(1)
    expect(row(2)?.status).toBe('synced')
    expect(summary.synced).toBe(1)
  })

  it('does not steal a FRESH `syncing` row another tab is actively holding', async () => {
    const claimTime = isoAgo(1_000)
    rows.push(httpMutationRow(3, { status: 'syncing', claimedAt: claimTime }))

    const summary = await pushPendingCommands()

    // Untouched: still owned by the live claim, same claim stamp, nothing sent.
    expect(mockedEdenPost).not.toHaveBeenCalled()
    expect(row(3)?.status).toBe('syncing')
    expect(row(3)?.claimedAt).toBe(claimTime)
    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 0 })
  })

  it('does not steal a `syncing` row with no claim stamp (age unknowable)', async () => {
    // Rows claimed by a build that predates `claimedAt`, and the fixture in
    // sync-queue-claim.test.ts:220, have no stamp. Its age cannot be proven,
    // so the anti-clobber rule wins over recovery.
    rows.push({ ...httpMutationRow(4), status: 'syncing' })

    const summary = await pushPendingCommands()

    expect(mockedEdenPost).not.toHaveBeenCalled()
    expect(row(4)?.status).toBe('syncing')
    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 0 })
  })

  it('stamps the claim time when a pending row moves to `syncing`', async () => {
    rows.push(httpMutationRow(5))

    await pushPendingCommands()

    const claim = claimWrites.find(
      (write) => write.id === 5 && write.changes.status === 'syncing'
    )
    expect(claim).toBeDefined()
    const claimedMs = Date.parse(String(claim?.changes.claimedAt))
    expect(Number.isFinite(claimedMs)).toBe(true)
    expect(Math.abs(claimedMs - Date.now())).toBeLessThan(5_000)
  })

  it('stops reclaiming at the tenant boundary: other scopes are untouched', async () => {
    rows.push(httpMutationRow(6, { tenantSlug: 'tenant-b', status: 'syncing', claimedAt: isoAgo(60 * 60_000) }))

    const summary = await pushPendingCommands()

    expect(mockedEdenPost).not.toHaveBeenCalled()
    expect(row(6)?.status).toBe('syncing')
    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 0 })
  })

  it('a hung replay request times out, releases the cycle and leaves the row pending', async () => {
    rows.push(httpMutationRow(7))
    // A fetch that never settles: without a per-request cap this holds the
    // scheduler's Web Lock for the tab's lifetime.
    mockedEdenPost.mockReturnValue(new Promise(() => undefined))

    vi.useFakeTimers()
    const run = pushPendingCommands()

    // Pump microtasks until the engine registers its timeout guard.
    let pump = 0
    while (vi.getTimerCount() === 0 && pump < 500) {
      await Promise.resolve()
      pump += 1
    }
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    vi.advanceTimersByTime(MUTATION_REQUEST_TIMEOUT_MS + 1)

    await expect(run).rejects.toThrow(/timed out/i)
    expect(row(7)?.status).toBe('pending')
  })
})
