import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('./versioning.repository', () => ({
  versioningRepository: {
    findEntryById: vi.fn(),
    findVersions: vi.fn(),
    findVersionById: vi.fn(),
    createVersion: vi.fn(),
    updateEntry: vi.fn(),
    updateWithExpectedVersion: vi.fn(),
  },
}))
vi.mock('@/commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/commands/deferred-work', () => ({ scheduleDeferredWork: vi.fn() }))
vi.mock('./retention.service', () => ({
  retentionService: { enforceRetention: vi.fn().mockResolvedValue({ deleted: 0, kept: 0, reason: '' }) },
}))

const { versioningService } = await import(`./versioning.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { versioningRepository } from './versioning.repository'
import { commandsRepository } from '@/commands/commands.repository'
import { retentionService } from './retention.service'

const repo = versioningRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const changelog = commandsRepository as unknown as { insertChangeLogEntries: ReturnType<typeof vi.fn> }
const retention = retentionService as unknown as { enforceRetention: ReturnType<typeof vi.fn> }

// No select/batch -> service uses the repository fallback paths.
const db = {} as Database

const entry = {
  id: 'e1',
  collectionId: 'c1',
  slug: 'post',
  status: 'draft',
  data: { title: 'new' },
  version: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

describe('versioningService tenant scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.findEntryById!.mockImplementation(async (_db: unknown, _id: string, tenantId?: string) =>
      tenantId === 't1' ? entry : undefined
    )
    repo.findVersionById!.mockResolvedValue({
      id: 'v1',
      entryId: 'e1',
      version: 1,
      data: { title: 'old' },
      createdBy: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    repo.findVersions!.mockResolvedValue([])
    repo.updateWithExpectedVersion!.mockResolvedValue({ ...entry, version: 3, data: { title: 'old' } })
    repo.createVersion!.mockResolvedValue({ id: 'v3', entryId: 'e1', version: 3 })
  })

  it('listVersions is reachable with tenant scope and passes tenantId to the entry lookup', async () => {
    const result = await versioningService.listVersions(db, 'e1', {}, 't1')
    expect(result.success).toBe(true)
    expect(repo.findEntryById).toHaveBeenCalledWith(db, 'e1', 't1')
  })

  it('listVersions rejects entries outside the tenant scope', async () => {
    const result = await versioningService.listVersions(db, 'e1', {}, 't2')
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.code).toBe('NOT_FOUND')
  })

  it('rollback threads tenantId through update, changelog and retention', async () => {
    const result = await versioningService.rollback(db, 'e1', 'v1', 'u1', 't1')
    expect(result.success).toBe(true)
    expect(repo.updateWithExpectedVersion).toHaveBeenCalledWith(
      db,
      'e1',
      2,
      expect.objectContaining({ version: 3 }),
      't1'
    )
    expect(changelog.insertChangeLogEntries).toHaveBeenCalledWith(
      expect.objectContaining({ tenantScope: 't1' })
    )
    expect(retention.enforceRetention).toHaveBeenCalledWith(db, 'e1', {}, 't1')
  })

  it('rollback rejects entries outside the tenant scope', async () => {
    const result = await versioningService.rollback(db, 'e1', 'v1', 'u1', 't2')
    expect(result.success).toBe(false)
    expect(repo.updateWithExpectedVersion).not.toHaveBeenCalled()
  })
})