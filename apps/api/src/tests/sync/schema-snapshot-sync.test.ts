import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const findChangesAfterCursor = vi.fn()
vi.mock('../../sync/sync.repository', () => ({
  syncRepository: {
    findChangesAfterCursor,
  },
}))

const { pullSyncChanges } = await import(`../../sync/sync.service?bypass=${Date.now()}`)

describe('schema snapshot sync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('includes schema snapshots in sync pull', async () => {
    const snapshot = {
      id: 's1',
      tenantId: 'global',
      schemaVersion: 1,
      payload: { fields: [] },
      createdAt: new Date().toISOString(),
    }

    const db = createSyncDbMock([[snapshot], []])
    findChangesAfterCursor.mockResolvedValueOnce([
      {
        sequence: 1,
        id: 'change-1',
        entityType: 'schema_snapshot',
        entityId: 's1',
        commandId: null,
        changeType: 'upsert',
        payload: snapshot,
        timestamp: new Date().toISOString(),
      },
    ])

    const res = await pullSyncChanges({
      db: db as unknown as Database,
      cursor: 0,
      limit: 10,
    })

    expect(
      res.changes.some((change: { entityType?: string }) => change.entityType === 'schema_snapshot')
    ).toBe(true)
    expect(db.insert).toHaveBeenCalledTimes(1)
  })
})

function createSyncDbMock(selectResults: unknown[][]) {
  let selectIndex = 0
  const makeSelectChain = () => {
    const result = selectResults[selectIndex] ?? []
    selectIndex++
    const chain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue(result),
    }
    return Object.assign(Promise.resolve(result), chain)
  }

  const insertChain = {
    values: vi.fn().mockResolvedValue(undefined),
  }

  return {
    select: vi.fn().mockImplementation(() => makeSelectChain()),
    insert: vi.fn().mockReturnValue(insertChain),
  }
}
