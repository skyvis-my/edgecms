import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findAll: vi.fn(),
    findByIds: vi.fn(),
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
vi.mock('@/commands/deferred-work', () => ({ scheduleDeferredWork: vi.fn() }))

const { entriesService } = await import(`./entries.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { retentionService } from '@/versioning/retention.service'

const repo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const colRepo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const retention = retentionService as unknown as { enforceRetention: ReturnType<typeof vi.fn> }

const db = {} as Database

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'e1',
    collectionId: 'c1',
    slug: 'post',
    status: 'draft',
    data: {},
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    publishAt: null,
    unpublishAt: null,
    ...overrides,
  }
}

function makeCollection(fields: Array<Record<string, unknown>> = []) {
  return {
    id: 'c1',
    tenantId: 't1',
    fields,
    defaultLocale: 'en',
    supportedLocales: ['en'],
  }
}

describe('scheduled-status arming guard (P2-3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    colRepo.findById!.mockResolvedValue(makeCollection())
  })

  it('rejects create directly in scheduled status (no publishAt possible)', async () => {
    const result = await entriesService.create(db, {
      collectionId: 'c1',
      status: 'scheduled',
      data: { title: 'Post' },
    })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('INVALID_TRANSITION')
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('rejects draft -> scheduled update without a resulting publishAt', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'draft', publishAt: null }))
    const result = await entriesService.update(db, 'e1', { status: 'scheduled' }, 'u1', undefined, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('INVALID_TRANSITION')
    expect(repo.update).not.toHaveBeenCalled()
  })

  it('reports INVALID_TRANSITION when a concurrent writer changed status first (P2-4 sequential)', async () => {
    repo.findById!.mockResolvedValueOnce(
      makeEntry({ status: 'scheduled', publishAt: '2099-01-01T00:00:00.000Z' })
    )
    repo.findById!.mockResolvedValue(makeEntry({ status: 'published', version: 2 }))
    repo.update!.mockResolvedValue(undefined)
    repo.createVersion!.mockResolvedValue({ id: 'v1' })

    const result = await entriesService.update(db, 'e1', { status: 'published' }, 'u1', undefined, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('INVALID_TRANSITION')
    // The write CASed on the status read at entry start.
    expect(repo.update).toHaveBeenCalledWith(
      db,
      'e1',
      expect.objectContaining({ status: 'published' }),
      't1',
      'scheduled'
    )
    expect(repo.createVersion).not.toHaveBeenCalled()
  })

  it('allows draft -> scheduled update when publishAt is supplied (schedulePublish path)', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'draft', publishAt: null }))
    repo.update!.mockResolvedValue(
      makeEntry({ status: 'scheduled', publishAt: '2099-01-01T00:00:00.000Z', version: 2 })
    )
    const result = await entriesService.update(
      db,
      'e1',
      { status: 'scheduled', publishAt: '2099-01-01T00:00:00.000Z' },
      'u1',
      undefined,
      't1'
    )
    expect(result.success).toBe(true)
  })
})

describe('entriesService REST publish lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    colRepo.findById!.mockResolvedValue(makeCollection())
    repo.createVersion!.mockResolvedValue({ id: 'v1' })
  })

  it('rejects archived -> published on REST PUT (INVALID_TRANSITION)', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'archived' }))
    const result = await entriesService.update(db, 'e1', { status: 'published' }, 'u1', undefined, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('INVALID_TRANSITION')
    expect(repo.update).not.toHaveBeenCalled()
  })

  it('rejects published -> scheduled on REST PUT', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'published' }))
    const result = await entriesService.update(db, 'e1', { status: 'scheduled' }, 'u1', undefined, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('INVALID_TRANSITION')
  })

  it('allows draft -> published on REST PUT', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'draft' }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'published', version: 2 }))
    const result = await entriesService.update(db, 'e1', { status: 'published' }, 'u1', undefined, 't1')
    expect(result.success).toBe(true)
  })

  it('allows same-status data edits (not a transition)', async () => {
    repo.findById!.mockResolvedValue(makeEntry({ status: 'published' }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'published', version: 2 }))
    const result = await entriesService.update(db, 'e1', { status: 'published', data: {} }, 'u1', undefined, 't1')
    expect(result.success).toBe(true)
  })

  it('same-status edit preserves a scheduled unpublish (does not supersede)', async () => {
    const future = '2099-01-01T00:00:00.000Z'
    repo.findById!.mockResolvedValue(makeEntry({ status: 'published', unpublishAt: future }))
    repo.update!.mockResolvedValue(makeEntry({ status: 'published', version: 2, unpublishAt: future }))

    const result = await entriesService.update(
      db,
      'e1',
      { status: 'published', data: { title: 'Edit' } },
      'u1',
      undefined,
      't1'
    )

    expect(result.success).toBe(true)
    const updateInput = repo.update!.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateInput.publishAt).toBeUndefined()
    expect(updateInput.unpublishAt).toBeUndefined()
    if (result.success) {
      expect((result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded).toBeUndefined()
    }
  })

  it('status-changing edit away from scheduled still supersedes the schedule', async () => {
    repo.findById!.mockResolvedValue(
      makeEntry({ status: 'scheduled', publishAt: '2099-01-01T00:00:00.000Z' })
    )
    repo.update!.mockResolvedValue(makeEntry({ status: 'draft', version: 2 }))

    const result = await entriesService.update(db, 'e1', { status: 'draft' }, 'u1', undefined, 't1')

    expect(result.success).toBe(true)
    const updateInput = repo.update!.mock.calls[0]?.[2] as Record<string, unknown>
    expect(updateInput.publishAt).toBeNull()
    expect(updateInput.unpublishAt).toBeNull()
  })

  it('rejects creating an entry directly as archived', async () => {
    colRepo.findById!.mockResolvedValue(makeCollection())
    const result = await entriesService.create(db, { collectionId: 'c1', status: 'archived', data: {} }, 'u1', 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('INVALID_TRANSITION')
  })

  it('passes tenantId to retention enforcement after update', async () => {
    repo.findById!.mockResolvedValue(makeEntry())
    repo.update!.mockResolvedValue(makeEntry({ version: 2 }))
    await entriesService.update(db, 'e1', { data: {} }, 'u1', undefined, 't1')
    expect(retention.enforceRetention).toHaveBeenCalledWith(db, 'e1', {}, 't1')
  })
})

describe('entriesService unknown field types', () => {
  beforeEach(() => vi.clearAllMocks())

  it('rejects entry data for a field with an unsupported type', async () => {
    colRepo.findById!.mockResolvedValue(
      makeCollection([{ name: 'x', type: 'bogus', required: false, localizable: false }])
    )
    const result = await entriesService.create(db, { collectionId: 'c1', data: { x: 'v' } }, 'u1', 't1')
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('unsupported type')
    }
  })
})