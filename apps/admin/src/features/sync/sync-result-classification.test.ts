import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY } from '@/lib/tenant-storage'

/**
 * E2 — `failed` + `replayed` is a definitive server-side failure and must be
 * visible (conflicted), not retired as `synced` with an error on a row no UI
 * reads.
 *
 * E5 — `CONCURRENT_REQUEST` is transient: the server deliberately leaves
 * `replayed` unset (sync.service.ts isCachedOutcome) because the outcome is
 * genuinely unknown while another request holds the key. The client used to
 * have no branch for it at all, so it retired into a permanent manual
 * conflict — and because resolving a conflict changes the payload, the
 * idempotency key changes too, so a later completion of the original
 * execution double-applies. It now returns the row to `pending` with a
 * bounded retry budget (10 attempts x 30 s cadence >= the server's 5-minute
 * COMMAND_IDEMPOTENCY_STALE_LEASE_MS) and only then conflicts it.
 */
const MAX_CONCURRENT_REQUEST_RETRIES = 10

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
  const actual = await import('./local-db?classifyReal')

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

const { pushPendingCommands } = await import(`./sync-engine?classify=${Date.now()}`)

function regularRow(id: number, overrides: Partial<FakeRow> = {}): FakeRow {
  return {
    id,
    envelope: {
      type: 'deleteEntry',
      payload: { entryId: `e-${id}` },
      timestamp: '2026-01-15T10:00:00.000Z',
    },
    status: 'pending',
    createdAt: '2026-01-15T10:00:00.000Z',
    tenantSlug: 'tenant-a',
    ...overrides,
  }
}

function failedResult(result: Record<string, unknown>): { results: unknown[] } {
  return { results: [{ index: 0, status: 'failed', ...result }] }
}

function pushedKeys(callIndex: number): string[] {
  const call = mockedEdenPostForTenant.mock.calls[callIndex] as [
    string,
    { commands: Array<Record<string, unknown>> },
    string | null,
  ]
  return call[1].commands.map((command) => command.idempotencyKey as string)
}

describe('terminal-vs-transient classification of push failures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rows.length = 0
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'tenant-a')
  })

  it('E2: routes failed+replayed to conflicted, not synced', async () => {
    rows.push(regularRow(100))
    mockedEdenPostForTenant.mockResolvedValueOnce(
      failedResult({
        replayed: true,
        error: { code: 'NOT_FOUND', message: 'Entry does not exist' },
      })
    )

    const summary = await pushPendingCommands()

    // A definitively-failed command must be visible: the conflicts page lists
    // `conflicted`; an error parked on a `synced` row is read by nothing.
    expect(rows[0].status).toBe('conflicted')
    expect(rows[0].error).toBe('Entry does not exist')
    expect(summary).toEqual({ synced: 0, conflicted: 1, failed: 0 })

    // It is still terminal for the auto-replay loop: conflicted rows are not
    // re-pushed, so no endless retry on a cached verdict.
    mockedEdenPostForTenant.mockClear()
    const retry = await pushPendingCommands()
    expect(mockedEdenPostForTenant).not.toHaveBeenCalled()
    expect(retry).toEqual({ synced: 0, conflicted: 0, failed: 0 })
  })

  it('E5: returns a CONCURRENT_REQUEST row to pending with an attempt count instead of conflicting it', async () => {
    rows.push(regularRow(110))
    mockedEdenPostForTenant.mockResolvedValueOnce(
      failedResult({
        // Server never marks CONCURRENT_REQUEST as replayed: still unsettled.
        error: { code: 'CONCURRENT_REQUEST', message: 'Command is being processed' },
      })
    )

    const summary = await pushPendingCommands()

    expect(rows[0].status).toBe('pending')
    expect(rows[0].concurrentRetries).toBe(1)
    // Surfaced as retrying: it stays in the pending badge, never in the
    // conflict inbox, and counts as neither synced nor conflicted.
    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 0 })
  })

  it('E5: keeps the same idempotency key across the retry and syncs once the server settles', async () => {
    rows.push(regularRow(120))
    mockedEdenPostForTenant
      .mockResolvedValueOnce(
        failedResult({ error: { code: 'CONCURRENT_REQUEST', message: 'processing' } })
      )
      .mockResolvedValueOnce({
        results: [{ index: 0, status: 'success', data: { id: 'entry-1' } }],
      })

    await pushPendingCommands()
    expect(rows[0].status).toBe('pending')
    expect(rows[0].concurrentRetries).toBe(1)

    const summary2 = await pushPendingCommands()

    // Same row identity + unchanged envelope => identical key, so the retry can
    // never double-apply: the server answers with the cached outcome.
    expect(pushedKeys(1)).toEqual(pushedKeys(0))
    expect(rows[0].status).toBe('synced')
    expect(rows[0].concurrentRetries).toBeUndefined()
    expect(summary2.synced).toBe(1)
  })

  it('E5: retires to conflicted only after the bounded retry budget is exhausted', async () => {
    rows.push(
      regularRow(130, { concurrentRetries: MAX_CONCURRENT_REQUEST_RETRIES })
    )
    mockedEdenPostForTenant.mockResolvedValueOnce(
      failedResult({ error: { code: 'CONCURRENT_REQUEST', message: 'processing' } })
    )

    const summary = await pushPendingCommands()

    // Budget spent: it is now a manual conflict (visible), not another silent
    // re-queue that could loop forever.
    expect(rows[0].status).toBe('conflicted')
    expect(rows[0].error).toMatch(/concurren/i)
    expect(summary).toEqual({ synced: 0, conflicted: 0, failed: 1 })
  })
})
