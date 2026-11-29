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
vi.mock('@/commands/deferred-work', () => ({
  scheduleDeferredWork: vi.fn((_source: unknown, promise: Promise<unknown>) => {
    void promise
  }),
}))
vi.mock('./retention.service', () => ({
  retentionService: { enforceRetention: vi.fn().mockResolvedValue({ deleted: 0, kept: 0, reason: '' }) },
}))

const { versioningService } = await import(`./versioning.service?bypass=${Date.now()}`)
import type { Database } from '@/database/db'
import { versioningRepository } from './versioning.repository'
import { commandsRepository } from '@/commands/commands.repository'

const repo = versioningRepository as unknown as Record<string, ReturnType<typeof vi.fn>>
const changelog = commandsRepository.insertChangeLogEntries as unknown as ReturnType<typeof vi.fn>

const entry = {
  id: 'e1',
  collectionId: 'c1',
  slug: 'post',
  status: 'draft',
  data: { title: 'current' },
  version: 2,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const sourceVersion = {
  id: 'v-source',
  entryId: 'e1',
  version: 1,
  data: { title: 'old' },
  createdBy: null,
  createdAt: '2026-01-01T00:00:00.000Z',
}

function recordedProvenance(): unknown {
  const call = changelog.mock.calls[0]?.[0] as {
    entries: Array<{ changes?: Record<string, unknown> }>
  }
  return call?.entries?.[0]?.changes?._rollbackFromVersion
}

beforeEach(() => {
  vi.clearAllMocks()
  changelog.mockResolvedValue(undefined)
  repo.findEntryById!.mockResolvedValue(entry)
  repo.findVersionById!.mockResolvedValue(sourceVersion)
  repo.findVersions!.mockResolvedValue([sourceVersion])
  repo.updateWithExpectedVersion!.mockResolvedValue({ ...entry, version: 3, data: { title: 'old' } })
  repo.createVersion!.mockResolvedValue({ id: 'v-new-sequential', entryId: 'e1', version: 3 })
})

describe('rollback provenance (sequential path)', () => {
  const db = {} as Database

  it('records the SOURCE version id, not the newly created version id', async () => {
    const result = await versioningService.rollback(db, 'e1', 'v-source', 'u1', 't1')
    expect(result.success).toBe(true)
    expect(recordedProvenance()).toBe('v-source')
  })
})

describe('rollback provenance (atomic batch path)', () => {
  it('records the SOURCE version id even though a new row id is generated for the insert', async () => {
    let insertedId: string | undefined
    const chain = {
      set: () => chain,
      where: () => chain,
      returning: () => chain,
      values: (v: { id: string }) => {
        insertedId = v.id
        return chain
      },
    }
    const db = {
      batch: vi.fn(async () => [
        [{ ...entry, version: 3, data: { title: 'old' } }],
        [{ id: insertedId, entryId: 'e1', version: 3, data: { title: 'old' } }],
      ]),
      update: () => chain,
      insert: () => chain,
    } as unknown as Database

    const result = await versioningService.rollback(db, 'e1', 'v-source', 'u1', 't1')
    expect(result.success).toBe(true)
    expect(insertedId).toBeDefined()
    expect(recordedProvenance()).toBe('v-source')
    expect(recordedProvenance()).not.toBe(insertedId)
  })
})