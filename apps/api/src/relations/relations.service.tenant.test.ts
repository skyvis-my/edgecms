import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn() },
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findById: vi.fn() },
}))
vi.mock('./relations.repository', () => ({
  relationsRepository: {
    link: vi.fn(),
    unlinkByEntries: vi.fn(),
    countBySourceEntryAndField: vi.fn(),
    findBySourceEntry: vi.fn(),
    findByTargetEntry: vi.fn(),
  },
}))

const { relationsService } = await import(`./relations.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { relationsRepository } from './relations.repository'

const entriesRepo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const colRepo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const relRepo = relationsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>

const db = {} as Database

const linkInput = {
  sourceEntryId: 'e1',
  targetEntryId: 'e2',
  sourceCollectionId: 'c1',
  targetCollectionId: 'c2',
  relationType: 'one-to-many' as const,
  fieldName: 'author',
}

function makeCollection(fields: Array<Record<string, unknown>>) {
  return { id: 'c1', tenantId: 't1', fields }
}

const relationField = {
  name: 'author',
  type: 'relation',
  required: false,
  localizable: false,
  options: { targetCollectionId: 'c2', relationType: 'one-to-many' },
}

describe('relationsService unlink tenant guard', () => {
  beforeEach(() => vi.clearAllMocks())

  it('rejects cross-tenant unlink and never issues the delete', async () => {
    entriesRepo.findById!.mockImplementation(async (_db: unknown, _id: string, tenantId?: string) =>
      tenantId === 't1' ? { id: 'e1', collectionId: 'c1' } : undefined
    )
    const result = await relationsService.unlink(
      db,
      { sourceEntryId: 'e1', targetEntryId: 'e2', fieldName: 'author' },
      't2'
    )
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('NOT_FOUND')
    expect(relRepo.unlinkByEntries).not.toHaveBeenCalled()
  })

  it('guard is unconditional: source lookup happens even without tenantId', async () => {
    entriesRepo.findById!.mockResolvedValue(undefined)
    const result = await relationsService.unlink(db, {
      sourceEntryId: 'e1',
      targetEntryId: 'e2',
      fieldName: 'author',
    })
    expect(entriesRepo.findById).toHaveBeenCalled()
    expect(result.success).toBe(false)
    expect(relRepo.unlinkByEntries).not.toHaveBeenCalled()
  })

  it('passes tenantId to the tenant-scoped delete on success', async () => {
    entriesRepo.findById!.mockResolvedValue({ id: 'e1', collectionId: 'c1' })
    relRepo.unlinkByEntries!.mockResolvedValue(true)
    const result = await relationsService.unlink(
      db,
      { sourceEntryId: 'e1', targetEntryId: 'e2', fieldName: 'author' },
      't1'
    )
    expect(result.success).toBe(true)
    expect(relRepo.unlinkByEntries).toHaveBeenCalledWith(db, 'e1', 'e2', 'author', 't1')
  })
})

describe('relationsService link field validation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    entriesRepo.findById!.mockImplementation(async (_db: unknown, id: string) =>
      id === 'e1' ? { id: 'e1', collectionId: 'c1' } : { id: 'e2', collectionId: 'c2' }
    )
    colRepo.findById!.mockResolvedValue(makeCollection([relationField]))
    relRepo.link!.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => ({
      id: 'r1',
      ...data,
    }))
  })

  it('links when fieldName/targetCollectionId match the source collection field definition', async () => {
    const result = await relationsService.link(db, linkInput, 't1')
    expect(result.success).toBe(true)
    expect(relRepo.link).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ tenantId: 't1', fieldName: 'author', targetCollectionId: 'c2' })
    )
  })

  it('rejects a targetCollectionId that differs from the field definition', async () => {
    const result = await relationsService.link(db, { ...linkInput, targetCollectionId: 'c3' }, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VALIDATION_ERROR')
    expect(relRepo.link).not.toHaveBeenCalled()
  })

  it('rejects a fieldName that is not a relation field', async () => {
    colRepo.findById!.mockResolvedValue(
      makeCollection([{ ...relationField, type: 'text' }])
    )
    const result = await relationsService.link(db, linkInput, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects an undeclared fieldName', async () => {
    const result = await relationsService.link(db, { ...linkInput, fieldName: 'ghost' }, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VALIDATION_ERROR')
  })

  it('rejects a forged sourceCollectionId that does not own the source entry', async () => {
    const result = await relationsService.link(db, { ...linkInput, sourceCollectionId: 'cX' }, 't1')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VALIDATION_ERROR')
  })
})