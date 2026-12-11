import { beforeEach, describe, expect, it, vi } from 'bun:test'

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
  retentionService: { enforceRetention: vi.fn().mockResolvedValue({ deleted: 0, kept: 0, reason: '' }) },
}))
vi.mock('@/commands/deferred-work', () => ({
  scheduleDeferredWork: vi.fn((_source: unknown, promise: Promise<unknown>) => {
    void promise
  }),
}))
vi.mock('./publishing-effects', () => ({
  runPublishingEffects: vi.fn().mockResolvedValue(undefined),
}))

const { entriesService } = await import(`./entries.service?bypass=${Date.now()}`)
import { SQL } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'

const repo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const colRepo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'e1',
    collectionId: 'c1',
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

beforeEach(() => {
  vi.clearAllMocks()
  colRepo.findById!.mockResolvedValue({
    id: 'c1',
    slug: 'posts',
    tenantId: 't1',
    fields: [],
    defaultLocale: 'en',
    supportedLocales: ['en'],
  })
  repo.findByCollectionAndSlug!.mockResolvedValue(undefined)
  repo.createVersion!.mockResolvedValue({ id: 'v-snap' })
})

describe('snapshot version semantics (sequential path)', () => {
  const db = {} as Database

  it('snapshots the WRITTEN version with post-update data so retention can protect the current version', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ version: 1 }))
    repo.update!.mockResolvedValue(makeEntry({ version: 2, data: { title: 'new' } }))

    const result = await entriesService.update(db, 'e1', { data: { title: 'new' } }, 'u1', undefined, 't1')
    expect(result.success).toBe(true)
    expect(repo.createVersion).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ entryId: 'e1', version: 2, data: { title: 'new' } })
    )
  })
})

/** Chainable builder stub for the atomic batch path. */
function makeBatchDb(opts: {
  updatedRows: unknown[]
  versionRows?: unknown[]
  captureInsert?: (values: Record<string, unknown>) => void
  captureConflictTarget?: (target: unknown) => void
  captureDelete?: () => void
}) {
  const chain = {
    set: () => chain,
    where: () => chain,
    returning: () => chain,
    values: (v: Record<string, unknown>) => {
      opts.captureInsert?.(v)
      return chain
    },
    onConflictDoNothing: (config: { target?: unknown } = {}) => {
      opts.captureConflictTarget?.(config.target)
      return chain
    },
  }
  return {
    batch: vi.fn(async () => [opts.updatedRows, opts.versionRows ?? [{ id: 'v-new' }]]),
    update: () => chain,
    insert: () => chain,
    delete: () => {
      opts.captureDelete?.()
      return chain
    },
  } as unknown as Database
}

describe('snapshot version semantics (atomic batch path)', () => {
  it('derives the snapshot version from the row the database wrote and inserts it collision-safely', async () => {
    let inserted: Record<string, unknown> | undefined
    let conflictTarget: unknown
    const db = makeBatchDb({
      updatedRows: [makeEntry({ version: 2, data: { title: 'new' } })],
      captureInsert: (v) => {
        inserted = v
      },
      captureConflictTarget: (t) => {
        conflictTarget = t
      },
    })
    repo.findById!.mockResolvedValue(makeEntry({ version: 1 }))

    const result = await entriesService.update(db, 'e1', { data: { title: 'new' } }, 'u1', undefined, 't1')
    expect(result.success).toBe(true)
    expect(inserted).toBeDefined()
    // The snapshot version is a SQL expression evaluated against the committed row,
    // not a JS number derived from the pre-read `existing.version + 1`, so two
    // concurrent saves cannot both label a snapshot with the same version.
    expect(inserted!.version).toBeInstanceOf(SQL)
    expect(conflictTarget).toBeDefined()
    // Same rule for the payload: it is read back out of the row the database
    // committed, not from this request's arguments, so a snapshot can never
    // describe `input.data` under a version someone else's write reached.
    // The VALUE semantics are pinned against a real sqlite batch by
    // entries.service.r3-snapshot-provenance.test.ts (D3a/D3b).
    expect(inserted!.data).toBeInstanceOf(SQL)
  })

  it('CAS conflict returns VERSION_CONFLICT and cleans up the orphan snapshot row', async () => {
    let deleted = false
    const db = makeBatchDb({
      updatedRows: [],
      captureDelete: () => {
        deleted = true
      },
    })
    repo.findById!.mockResolvedValue(makeEntry({ version: 3 }))

    const result = await entriesService.update(db, 'e1', { data: { title: 'x' } }, 'u1', 2, 't1')
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VERSION_CONFLICT')
    }
    expect(deleted).toBe(true)
  })
})

describe('optimistic CAS (sequential path)', () => {
  const db = {} as Database

  it('returns VERSION_CONFLICT when optimisticVersion mismatches and writes nothing', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ version: 3 }))
    repo.updateWithVersion!.mockResolvedValue(undefined)

    const result = await entriesService.update(db, 'e1', { data: { title: 'x' } }, 'u1', 2, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VERSION_CONFLICT')
    expect(repo.updateWithVersion).toHaveBeenCalledWith(
      db,
      'e1',
      2,
      expect.objectContaining({ version: 4 }),
      't1',
      undefined
    )
    expect(repo.createVersion).not.toHaveBeenCalled()
  })

  it('succeeds when optimisticVersion matches', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ version: 3 }))
    repo.updateWithVersion!.mockResolvedValue(makeEntry({ version: 4 }))

    const result = await entriesService.update(db, 'e1', { data: { title: 'x' } }, 'u1', 3, 't1')
    expect(result.success).toBe(true)
  })
})