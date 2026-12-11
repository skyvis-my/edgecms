import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { asMockedObj } from '../../../test-utils/typed-mock'
import type { EntryRow } from '../../entries/entries.repository'

vi.mock('../../entries/entries.repository', () => ({
  entriesRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findByIds: vi.fn(),
    findByCollectionAndSlug: vi.fn(),
    findSlugsByPrefix: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateWithVersion: vi.fn(),
    deleteById: vi.fn(),
    createVersion: vi.fn(),
    findVersions: vi.fn(),
  },
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findBySlug: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
  },
}))

import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '../../entries/entries.repository'
import { entriesService } from '../../entries/entries.service'
import { ftsService } from '../../search/fts.service'

const mockEntriesRepo = asMockedObj(entriesRepository)
const mockCollectionsRepo = asMockedObj(collectionsRepository)

function makeEntryRow(overrides: Partial<EntryRow> = {}): EntryRow {
  return {
    id: 'test-entry-id',
    collectionId: 'test-collection-id',
    slug: 'test-entry',
    status: 'draft',
    data: { title: 'Test Entry' },
    version: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    publishAt: null,
    unpublishAt: null,
    ...overrides,
  }
}

function makeCollectionRow(overrides: Partial<CollectionRow> = {}): CollectionRow {
  return {
    id: 'test-collection-id',
    tenantId: 'tenant-1',
    name: 'Test Collection',
    slug: 'test-collection',
    singleton: false,
    fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    displayName: null,
    description: null,
    icon: null,
    color: null,
    listFields: null,
    searchFields: null,
    defaultSort: null,
    defaultSortOrder: null,
    ...overrides,
  }
}

describe('FTS sync wiring in entriesService', () => {
  const db = {} as Database
  let syncSpy: ReturnType<typeof vi.spyOn>
  let removeSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    syncSpy = vi.spyOn(ftsService, 'syncPublishedEntry').mockResolvedValue(true)
    removeSpy = vi.spyOn(ftsService, 'removeEntry').mockResolvedValue(true)
    mockCollectionsRepo.findById.mockResolvedValue(makeCollectionRow())
    mockEntriesRepo.findByCollectionAndSlug.mockResolvedValue(undefined)
    mockEntriesRepo.findSlugsByPrefix.mockResolvedValue([])
    mockEntriesRepo.createVersion.mockResolvedValue(undefined)
  })

  it('syncs FTS when a published entry is updated', async () => {
    const existing = makeEntryRow({ status: 'published' })
    mockEntriesRepo.findById.mockResolvedValue(existing)
    mockEntriesRepo.update.mockImplementation(async (_db, _id, payload) => ({
      ...existing,
      ...(payload as Partial<EntryRow>),
    }))

    const result = await entriesService.update(db, existing.id, { data: { title: 'New' } }, 'user-1', undefined, 'tenant-1')

    expect(result.success).toBe(true)
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy.mock.calls[0]?.[1]).toMatchObject({ id: existing.id, tenantId: 'tenant-1' })
    expect(removeSpy).not.toHaveBeenCalled()
  })

  it('removes FTS entry when a published entry is unpublished', async () => {
    const existing = makeEntryRow({ status: 'published' })
    mockEntriesRepo.findById.mockResolvedValue(existing)
    mockEntriesRepo.update.mockImplementation(async (_db, _id, payload) => ({
      ...existing,
      ...(payload as Partial<EntryRow>),
    }))

    const result = await entriesService.update(
      db,
      existing.id,
      { status: 'draft', data: { title: 'New' } },
      'user-1',
      undefined,
      'tenant-1'
    )

    expect(result.success).toBe(true)
    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it('syncs FTS when an entry is created already published', async () => {
    mockEntriesRepo.create.mockImplementation(async (_db, data) => data as EntryRow)

    const result = await entriesService.create(
      db,
      { collectionId: 'test-collection-id', status: 'published', data: { title: 'Hello' } },
      'user-1',
      'tenant-1'
    )

    expect(result.success).toBe(true)
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(syncSpy.mock.calls[0]?.[1]).toMatchObject({ tenantId: 'tenant-1' })
  })

  it('removes FTS entry on delete', async () => {
    const existing = makeEntryRow({ status: 'published' })
    mockEntriesRepo.findById.mockResolvedValue(existing)
    mockEntriesRepo.deleteById.mockResolvedValue(true)

    const result = await entriesService.deleteById(db, existing.id, 'tenant-1')

    expect(result.success).toBe(true)
    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy.mock.calls[0]?.[1]).toBe(existing.id)
  })
})
