import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('./collections.repository', () => ({
  collectionsRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findBySlug: vi.fn(),
    findSlugsByPrefix: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
  },
}))
vi.mock('@/commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('./schema-snapshots.repository', () => ({
  schemaSnapshotsRepository: {
    findLatestSnapshot: vi.fn().mockResolvedValue(undefined),
    createSnapshot: vi.fn().mockResolvedValue(undefined),
  },
}))
vi.mock('@/graphql/graphql-schema.builder', () => ({ clearGraphQLSchemaCache: vi.fn() }))

const { collectionsService } = await import(`./collections.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { collectionsRepository } from './collections.repository'

const repo = collectionsRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const db = {} as Database

const textField = { name: 'title', type: 'text', required: false, localizable: false }

describe('collectionsService field definition validation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.findAll!.mockResolvedValue([])
    repo.findSlugsByPrefix!.mockResolvedValue([])
    repo.create!.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => ({
      id: 'c1',
      ...data,
    }))
    repo.findById!.mockResolvedValue({
      id: 'c1',
      tenantId: 't1',
      name: 'Posts',
      slug: 'posts',
      fields: [textField],
      defaultLocale: 'en',
      supportedLocales: ['en'],
      description: null,
    })
    repo.update!.mockImplementation(async (_db: unknown, _id: string, data: Record<string, unknown>) => ({
      id: 'c1',
      ...data,
    }))
  })

  it('create rejects an unknown field type', async () => {
    const result = await collectionsService.create(
      db,
      { name: 'Posts', fields: [{ ...textField, type: 'bogus' }] },
      't1'
    )
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('unsupported type')
    }
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('create rejects duplicate field names', async () => {
    const result = await collectionsService.create(
      db,
      { name: 'Posts', fields: [textField, { ...textField }] },
      't1'
    )
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('Duplicate field name')
    }
  })

  it('create accepts supported field types', async () => {
    const result = await collectionsService.create(db, { name: 'Posts', fields: [textField] }, 't1')
    expect(result.success).toBe(true)
  })

  it('update rejects duplicate field names', async () => {
    const result = await collectionsService.update(
      db,
      'c1',
      { fields: [textField, { ...textField }] },
      't1'
    )
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VALIDATION_ERROR')
    expect(repo.update).not.toHaveBeenCalled()
  })

  it('update rejects an unknown field type', async () => {
    const result = await collectionsService.update(
      db,
      'c1',
      { fields: [{ ...textField, type: 'bogus' }] },
      't1'
    )
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('VALIDATION_ERROR')
  })
})