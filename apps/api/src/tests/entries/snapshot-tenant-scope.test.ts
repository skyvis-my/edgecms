import { beforeEach, describe, expect, it, vi } from 'bun:test'

/**
 * R1 — every `entry_versions` row this service writes must carry a tenant scope.
 *
 * A snapshot with `tenantId: NULL` is invisible to any `tenant_id` predicate and
 * inconsistent with the `'global'` value that
 * drizzle/migrations/0033_tenant_columns_backfill.sql writes for unmatched rows,
 * so the history of a real tenant entry becomes unfindable while the entry row
 * still names its tenant. `snapshotTenantId(scope, row)` resolves
 * request scope -> entry row -> 'global'.
 *
 * Guard tests for an invariant that holds at three write sites; they are RED
 * whenever a site regresses to `tenantId ?? null`.
 */
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findByCollectionAndSlug: vi.fn(),
    findSlugsByPrefix: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateWithVersion: vi.fn(),
    deleteById: vi.fn(),
    createVersion: vi.fn(),
  },
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findById: vi.fn(), findBySlug: vi.fn(), findByIds: vi.fn() },
}))
vi.mock('@/versioning/retention.service', () => ({
  retentionService: {
    enforceRetention: vi.fn().mockResolvedValue({ deleted: 0, kept: 0, reason: '' }),
  },
}))
vi.mock('@/commands/deferred-work', () => ({
  scheduleDeferredWork: vi.fn((_source: unknown, promise: Promise<unknown>) => {
    void promise
  }),
}))
vi.mock('./publishing-effects', () => ({
  runPublishingEffects: vi.fn().mockResolvedValue(undefined),
}))

const { entriesService } = await import(`../../entries/entries.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'

const repo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const colRepo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'e1',
    collectionId: 'c1',
    tenantId: 'tenant-row',
    slug: 'post',
    status: 'draft',
    data: { title: 'old' },
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    publishAt: null,
    unpublishAt: null,
    ...overrides,
  }
}

/** Chainable builder stub that records the snapshot INSERT values. */
function makeBatchDb(updatedRows: unknown[], captureInsert: (v: Record<string, unknown>) => void) {
  const chain = {
    set: () => chain,
    where: () => chain,
    returning: () => chain,
    values: (v: Record<string, unknown>) => {
      captureInsert(v)
      return chain
    },
    onConflictDoNothing: () => chain,
  }
  return {
    batch: vi.fn(async () => [updatedRows, [{ id: 'v-new' }]]),
    update: () => chain,
    insert: () => chain,
    delete: () => chain,
  } as unknown as Database
}

beforeEach(() => {
  vi.clearAllMocks()
  colRepo.findById!.mockResolvedValue({
    id: 'c1',
    slug: 'posts',
    tenantId: 'tenant-row',
    fields: [],
    defaultLocale: 'en',
    supportedLocales: ['en'],
  })
  repo.findByCollectionAndSlug!.mockResolvedValue(undefined)
  repo.createVersion!.mockResolvedValue({ id: 'v-snap' })
})

describe('entry_versions snapshots never lose the tenant scope', () => {
  it('S1 sequential path falls back to the entry row when the call has no scope', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ version: 1 }))
    repo.update!.mockResolvedValue(makeEntry({ version: 2, data: { title: 'new' } }))

    const result = await entriesService.update(
      {} as Database,
      'e1',
      { data: { title: 'new' } },
      'u1',
      undefined,
      undefined
    )

    expect(result.success).toBe(true)
    expect(repo.createVersion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entryId: 'e1', tenantId: 'tenant-row' })
    )
  })

  it('S2 converges an unscoped row on the legacy tenant instead of NULL', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ version: 1, tenantId: null }))
    repo.update!.mockResolvedValue(makeEntry({ version: 2, tenantId: null }))

    const result = await entriesService.update(
      {} as Database,
      'e1',
      { data: { title: 'new' } },
      'u1',
      undefined,
      undefined
    )

    expect(result.success).toBe(true)
    expect(repo.createVersion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'global' })
    )
  })

  it('S3 atomic batch path stamps the scope on the correlated-subquery snapshot', async () => {
    let inserted: Record<string, unknown> | undefined
    const db = makeBatchDb([makeEntry({ version: 2, data: { title: 'new' } })], (v) => {
      inserted = v
    })
    repo.findById!.mockResolvedValue(makeEntry({ version: 1 }))

    const result = await entriesService.update(db, 'e1', { data: { title: 'new' } }, 'u1', undefined, undefined)

    expect(result.success).toBe(true)
    expect(inserted).toBeDefined()
    expect(inserted!.tenantId).toBe('tenant-row')
  })

  it('S4 a request scope always wins over the row', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ version: 1 }))
    repo.update!.mockResolvedValue(makeEntry({ version: 2 }))

    const result = await entriesService.update(
      {} as Database,
      'e1',
      { data: { title: 'new' } },
      'u1',
      undefined,
      'scope-tenant'
    )

    expect(result.success).toBe(true)
    expect(repo.createVersion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: 'scope-tenant' })
    )
  })
})
