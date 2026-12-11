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
  scheduleDeferredWork: vi.fn((_source: unknown, promise: Promise<unknown>, _task: string) => {
    void promise
  }),
}))
vi.mock('@/cache/invalidation.service', () => ({
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: ['snapshot:posts:en:list'] }),
}))
vi.mock('@/cache/cdn-purge.service', () => ({
  cdnPurgeService: {
    purgeCloudflareCacheTags: vi.fn().mockResolvedValue({ success: true, tagsPurged: [] }),
    dispatchFrontendRevalidation: vi.fn().mockResolvedValue(undefined),
  },
}))
vi.mock('@/webhooks/event-bus', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/ai/rag.service', () => ({
  ragService: {
    indexPublishedEntry: vi.fn().mockResolvedValue(true),
    removeEntryVectors: vi.fn().mockResolvedValue(undefined),
  },
}))

const { entriesService } = await import(`./entries.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { invalidateByTags } from '@/cache/invalidation.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { eventBus } from '@/webhooks/event-bus'
import { commandsRepository } from '@/commands/commands.repository'
import { ragService } from '@/ai/rag.service'
import { scheduleDeferredWork } from '@/commands/deferred-work'

const repo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const colRepo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const invalidate = invalidateByTags as unknown as ReturnType<typeof vi.fn>
const purge = cdnPurgeService.purgeCloudflareCacheTags as unknown as ReturnType<typeof vi.fn>
const emit = eventBus.emit as unknown as ReturnType<typeof vi.fn>
const changelog = commandsRepository.insertChangeLogEntries as unknown as ReturnType<typeof vi.fn>
const rag = ragService as unknown as Record<string, ReturnType<typeof vi.fn>>
const deferred = scheduleDeferredWork as unknown as ReturnType<typeof vi.fn>

const db = {} as Database
const kv = {} as KVNamespace
const env = {} as Env
const effects = { env, kv, userId: 'u1' }

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'e1',
    collectionId: 'c1',
    slug: 'post',
    status: 'draft',
    data: { title: 't' },
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    publishAt: null,
    unpublishAt: null,
    ...overrides,
  }
}

function deferredTasks(): string[] {
  return deferred.mock.calls.map((call) => call[2] as string)
}

describe('REST publishing side effects', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    invalidate.mockResolvedValue({ invalidatedKeys: ['snapshot:posts:en:list'] })
    changelog.mockResolvedValue(undefined)
    emit.mockResolvedValue(undefined)
    rag.indexPublishedEntry!.mockResolvedValue(true)
    rag.removeEntryVectors!.mockResolvedValue(undefined)
    colRepo.findById!.mockResolvedValue({
      id: 'c1',
      slug: 'posts',
      tenantId: 't1',
      fields: [],
      defaultLocale: 'en',
      supportedLocales: ['en'],
    })
    repo.createVersion!.mockResolvedValue({ id: 'v-snap' })
    repo.findByCollectionAndSlug!.mockResolvedValue(undefined)
  })

  it('REST publish triggers invalidation, webhook emit, audit change-log and RAG indexing', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'draft' }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'published', version: 2 }))

    const result = await entriesService.update(db, 'e1', { status: 'published' }, 'u1', undefined, 't1', effects)
    expect(result.success).toBe(true)

    expect(invalidate).toHaveBeenCalledWith(db, kv, ['collection:c1', 'entry:e1'], {
      tenantScope: 't1',
    })
    expect(emit).toHaveBeenCalledWith(
      'entry.published',
      expect.objectContaining({
        before: expect.objectContaining({ status: 'draft' }),
        after: expect.objectContaining({ status: 'published' }),
      })
    )
    expect(changelog).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: null,
        tenantScope: 't1',
        entries: [expect.objectContaining({ entityType: 'entry', entityId: 'e1', action: 'update' })],
      })
    )
    expect(deferredTasks()).toContain('cdn_cache_purge')
    expect(deferredTasks()).toContain('rag_indexing')
    expect(rag.indexPublishedEntry).toHaveBeenCalledWith(db, env, 'e1', 't1')
    expect(purge).toHaveBeenCalledWith(env, ['collection:c1', 'entry:e1'])
  })

  it('command path (no effects context) does not double-fire side effects', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'draft' }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'published', version: 2 }))

    const result = await entriesService.update(db, 'e1', { status: 'published' }, 'u1', undefined, 't1')
    expect(result.success).toBe(true)
    expect(invalidate).not.toHaveBeenCalled()
    expect(emit).not.toHaveBeenCalled()
    expect(changelog).not.toHaveBeenCalled()
    expect(rag.indexPublishedEntry).not.toHaveBeenCalled()
  })

  it('REST create emits entry.created and records the change log', async () => {
    repo.findSlugsByPrefix!.mockResolvedValue([])
    repo.create!.mockResolvedValue(makeEntry())

    const result = await entriesService.create(
      db,
      { collectionId: 'c1', data: { title: 't' } },
      'u1',
      't1',
      effects
    )
    expect(result.success).toBe(true)
    expect(emit).toHaveBeenCalledWith('entry.created', expect.anything())
    expect(changelog).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [expect.objectContaining({ action: 'create', entityId: 'e1' })],
      })
    )
    expect(invalidate).toHaveBeenCalledWith(db, kv, ['collection:c1', 'entry:e1'], {
      tenantScope: 't1',
    })
  })

  it('REST create-as-published emits entry.created AND entry.published (P3-10)', async () => {
    repo.findSlugsByPrefix!.mockResolvedValue([])
    repo.create!.mockResolvedValue(makeEntry({ status: 'published' }))

    const result = await entriesService.create(
      db,
      { collectionId: 'c1', status: 'published', data: { title: 't' } },
      'u1',
      't1',
      effects
    )
    expect(result.success).toBe(true)
    expect(emit).toHaveBeenCalledWith('entry.created', expect.anything())
    expect(emit).toHaveBeenCalledWith('entry.published', expect.anything())
  })

  it('REST unpublish emits entry.unpublished and removes vectors', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'published' }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'draft', version: 2 }))

    const result = await entriesService.update(db, 'e1', { status: 'draft' }, 'u1', undefined, 't1', effects)
    expect(result.success).toBe(true)
    expect(emit).toHaveBeenCalledWith('entry.unpublished', expect.anything())
    expect(rag.removeEntryVectors).toHaveBeenCalledWith(db, env, 'e1', 't1')
    expect(rag.indexPublishedEntry).not.toHaveBeenCalled()
  })

  it('REST delete emits entry.deleted, records delete change-log and removes vectors', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'published' }))
    repo.deleteById!.mockResolvedValue(true)

    const result = await entriesService.deleteById(db, 'e1', 't1', effects)
    expect(result.success).toBe(true)
    expect(emit).toHaveBeenCalledWith('entry.deleted', expect.anything())
    expect(changelog).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [expect.objectContaining({ action: 'delete', entityId: 'e1' })],
      })
    )
    expect(rag.removeEntryVectors).toHaveBeenCalledWith(db, env, 'e1', 't1')
  })

  it('vector removal is skipped with a log when removeEntryVectors is not available yet', async () => {
    const saved = rag.removeEntryVectors
    rag.removeEntryVectors = undefined as unknown as ReturnType<typeof vi.fn>
    try {
      repo.findById!.mockResolvedValue(makeEntry({ status: 'published' }))
      repo.update!.mockResolvedValue(makeEntry({ status: 'draft', version: 2 }))
      const result = await entriesService.update(db, 'e1', { status: 'draft' }, 'u1', undefined, 't1', effects)
      expect(result.success).toBe(true)
      expect(emit).toHaveBeenCalledWith('entry.unpublished', expect.anything())
    } finally {
      rag.removeEntryVectors = saved as ReturnType<typeof vi.fn>
    }
  })

  it('side-effect failures never block the write (best-effort)', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'draft' }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'published', version: 2 }))
    invalidate.mockRejectedValue(new Error('kv down'))
    changelog.mockRejectedValue(new Error('d1 down'))
    emit.mockRejectedValue(new Error('bus down'))

    const result = await entriesService.update(db, 'e1', { status: 'published' }, 'u1', undefined, 't1', effects)
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.status).toBe('published')
  })
})