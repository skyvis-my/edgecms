import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findVersions: vi.fn(),
    findVersionMetadata: vi.fn(),
  },
}))

const { retentionService } = await import(`./retention.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'

const repo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>

const mockDeleteWhere = vi.fn().mockResolvedValue(undefined)
const db = { delete: vi.fn(() => ({ where: mockDeleteWhere })) } as unknown as Database

function makeVersions(count: number) {
  const now = new Date().toISOString()
  return Array.from({ length: count }, (_, i) => ({
    id: `v${i + 1}`,
    entryId: 'e1',
    version: i + 1,
    createdBy: null,
    createdAt: now,
  }))
}

describe('retentionService tenant scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    repo.findVersionMetadata!.mockResolvedValue(makeVersions(60))
  })

  it('fires for tenant entries when tenantId is provided (keep-N enforced)', async () => {
    repo.findById!.mockImplementation(async (_db: unknown, _id: string, tenantId?: string) =>
      tenantId === 't1' ? { id: 'e1', version: 60 } : undefined
    )
    const result = await retentionService.enforceRetention(db, 'e1', { maxVersions: 5 }, 't1')
    expect(repo.findById).toHaveBeenCalledWith(db, 'e1', 't1')
    // 60 versions, current (v60) never deleted, keep 5 of the remaining 59 -> 54 deleted
    expect(result.deleted).toBe(54)
    expect(result.kept).toBe(6)
    expect(db.delete).toHaveBeenCalled()
  })

  it('is a safe no-op when the entry is not visible in the given tenant scope', async () => {
    repo.findById!.mockImplementation(async (_db: unknown, _id: string, tenantId?: string) =>
      tenantId === 't1' ? { id: 'e1', version: 60 } : undefined
    )
    const result = await retentionService.enforceRetention(db, 'e1', { maxVersions: 5 }, 't2')
    expect(result.deleted).toBe(0)
    expect(db.delete).not.toHaveBeenCalled()
  })

  it('fails closed (no deletion) when tenantId is omitted and the repository throws', async () => {
    repo.findById!.mockRejectedValue(new Error('Tenant scope is required'))
    const result = await retentionService.enforceRetention(db, 'e1', { maxVersions: 5 })
    expect(result.deleted).toBe(0)
    expect(db.delete).not.toHaveBeenCalled()
  })

  it('issues bounded DELETE batches instead of one unbounded inArray', async () => {
    // The age policy can mark an entry's whole history at once, and D1 binds one
    // parameter per id, so the delete must be chunked (100 ids/statement, the same
    // bound as findByIds and append-only-retention).
    const aged = Array.from({ length: 250 }, (_, i) => ({
      id: `w${i + 1}`,
      entryId: 'e1',
      version: i + 1,
      createdBy: null,
      createdAt: new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString(),
    }))
    repo.findVersionMetadata!.mockResolvedValue(aged)
    repo.findById!.mockResolvedValue({ id: 'e1', version: 250 })

    const result = await retentionService.enforceRetention(db, 'e1', { maxAgeDays: 90 }, 't1')

    // 250 rows, current v250 protected -> 249 prunable -> 3 statements of <=100.
    expect(result.deleted).toBe(249)
    expect(db.delete).toHaveBeenCalledTimes(3)
  })
})