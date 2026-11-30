/**
 * ROUND 4 / LANE r4f3-asset-lifecycle — DEFECT 1
 *
 * bulk hard-delete used to fan out one r2.delete + one D1 UPDATE per key with
 * an unbounded Promise.all, AFTER assetsRepository.deleteByIds had already
 * committed. Two consequences:
 *   1. a few hundred ids blow the Worker subrequest budget and the platform
 *      aborts mid-loop, leaving a partial state with no ledger;
 *   2. the object keys lived only in an in-memory Map at the moment of the
 *      commit, so a crash between the commit and the enqueue left R2 objects
 *      referenced by nothing — unrecoverable, because r2.list is never called.
 *
 * Pinned invariants:
 *   a) the durable GC intent is written BEFORE the destructive commit, and
 *      survives a commit failure;
 *   b) the in-request R2/D1 fan-out is chunked (bounded concurrency) and
 *      budgeted, and whatever is not attempted stays pending in the outbox;
 *   c) an oversized id list is refused rather than fanned out.
 *
 * The assets repository is mocked (canned rows) while the r2_gc_outbox ledger
 * runs on a REAL SQLite D1 harness, so "the key is still recorded" is proven by
 * row state and not by a spy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { r2GcRepository } from '../../assets/r2-gc.repository'

vi.mock('../../assets/assets.repository', () => ({
  assetsRepository: {
    findByIdsIncludingDeleted: vi.fn(),
    deleteByIds: vi.fn(),
  },
}))

import { assetsRepository } from '../../assets/assets.repository'

const assetsServiceModule = await import(`../../assets/assets.service?bypass=${Date.now()}`)
const { assetsService } = assetsServiceModule
const exportedChunk = (assetsServiceModule as unknown as { ASSET_GC_CHUNK_SIZE?: number })
  .ASSET_GC_CHUNK_SIZE
const exportedBudget = (
  assetsServiceModule as unknown as { ASSET_GC_DIRECT_DELETE_BUDGET?: number }
).ASSET_GC_DIRECT_DELETE_BUDGET

const mockRepo = assetsRepository as unknown as {
  findByIdsIncludingDeleted: ReturnType<typeof vi.fn>
  deleteByIds: ReturnType<typeof vi.fn>
}

const TENANT = 'tenant-acme'

function assetRows(count: number, keysPerAsset: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `a${i}`,
    tenantId: TENANT,
    originalKey: `tenants/acme/assets/a${i}/original/photo.jpg`,
    variants: Array.from({ length: keysPerAsset - 1 }, (_, j) => ({
      objectKey: `tenants/acme/assets/a${i}/variants/v${j}.webp`,
    })),
  }))
}

function allKeys(rows: ReturnType<typeof assetRows>): string[] {
  return rows.flatMap((row) => [
    row.originalKey,
    ...row.variants.map((variant) => variant.objectKey),
  ])
}

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  vi.clearAllMocks()
})

afterEach(() => harness?.close())

async function ledger(status?: string): Promise<Array<{ object_key: string; status: string }>> {
  const where = status ? 'WHERE status = ?' : ''
  const args = status ? [status] : []
  const r = await harness.execute(
    `SELECT object_key, status FROM r2_gc_outbox ${where} ORDER BY object_key`,
    args
  )
  return r.rows.map((row) => ({ object_key: String(row[0]), status: String(row[1]) }))
}

describe('hardDelete records the durable GC intent before the destructive commit', () => {
  it('keeps every key in the outbox when the DB commit fails after enqueueing', async () => {
    const rows = assetRows(2, 3)
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce(rows)
    // Crash exactly where the old code could lose the keys: the commit blows up
    // and the only durable copy of the keys must already be the outbox.
    mockRepo.deleteByIds.mockRejectedValueOnce(new Error('D1 commit failed'))

    await expect(
      assetsService.hardDelete(db, {} as R2Bucket, ['a0', 'a1'], TENANT)
    ).rejects.toThrow('D1 commit failed')

    const recorded = await ledger()
    expect(recorded.map((row) => row.object_key).sort()).toEqual(allKeys(rows).sort())
  })

  it('enqueues BEFORE assetsRepository.deleteByIds (call order is the fix)', async () => {
    const rows = assetRows(1, 2)
    const order: string[] = []
    const originalEnqueue = r2GcRepository.enqueueKeys.bind(r2GcRepository)
    const enqueueSpy = vi
      .spyOn(r2GcRepository, 'enqueueKeys')
      .mockImplementation(async (target, tenantId, keys) => {
        order.push('enqueue')
        return originalEnqueue(target, tenantId, keys)
      })
    mockRepo.findByIdsIncludingDeleted.mockImplementation(async () => {
      order.push('find')
      return rows
    })
    mockRepo.deleteByIds.mockImplementation(async () => {
      order.push('commit')
      return rows.map((row) => row.id)
    })
    const r2 = { delete: vi.fn(async () => undefined) } as unknown as R2Bucket

    try {
      await assetsService.hardDelete(db, r2, ['a0'], TENANT)
      expect(order).toEqual(['find', 'enqueue', 'commit'])
    } finally {
      enqueueSpy.mockRestore()
    }
  })
})

describe('hardDelete bounds the in-request R2/D1 fan-out', () => {
  it('publishes a chunk size and a per-invocation delete budget', () => {
    expect(typeof exportedChunk).toBe('number')
    expect(typeof exportedBudget).toBe('number')
    expect(exportedChunk!).toBeGreaterThan(0)
    expect(exportedBudget!).toBeGreaterThan(0)
  })

  it('never exceeds the chunk concurrency and stops at the budget', async () => {
    const rows = assetRows(100, 9)
    const keys = allKeys(rows)
    expect(keys.length).toBe(900)
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce(rows)
    mockRepo.deleteByIds.mockResolvedValueOnce(rows.map((row) => row.id))

    let inFlight = 0
    let maxInFlight = 0
    const deleteMock = vi.fn(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
    })
    const r2 = { delete: deleteMock } as unknown as R2Bucket

    const result = await assetsService.hardDelete(db, r2, rows.map((row) => row.id), TENANT)

    expect(deleteMock.mock.calls.length).toBeLessThanOrEqual(exportedBudget!)
    expect(deleteMock.mock.calls.length).toBeGreaterThan(0)
    expect(maxInFlight).toBeLessThanOrEqual(exportedChunk!)
    // Rows are gone but the un-attempted keys are NOT lost: they stay as
    // pending ledger rows for the GC cron to drain.
    expect(result.deletedIds).toHaveLength(100)
    expect(result.r2Failures).toEqual([])
    const pending = await ledger('pending')
    expect(pending.length).toBe(keys.length - deleteMock.mock.calls.length)
  })

  it('finalises attempted keys under their own tenant predicate', async () => {
    const rows = assetRows(1, 2)
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce(rows)
    mockRepo.deleteByIds.mockResolvedValueOnce(rows.map((row) => row.id))
    const r2 = { delete: vi.fn(async () => undefined) } as unknown as R2Bucket

    await assetsService.hardDelete(db, r2, ['a0'], TENANT)

    const after = await ledger()
    expect(after.every((row) => row.status === 'sent')).toBe(true)
  })
})

describe('hardDelete refuses an oversized id list', () => {
  it('throws before touching the DB or R2 above the batch cap', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `a${i}`)
    const r2 = { delete: vi.fn(async () => undefined) } as unknown as R2Bucket

    await expect(assetsService.hardDelete(db, r2, ids, TENANT)).rejects.toThrow(/100/)

    expect(mockRepo.findByIdsIncludingDeleted).not.toHaveBeenCalled()
    expect(mockRepo.deleteByIds).not.toHaveBeenCalled()
    expect(r2.delete).not.toHaveBeenCalled()
  })

  it('accepts exactly the batch cap', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `a${i}`)
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce([])
    const r2 = { delete: vi.fn(async () => undefined) } as unknown as R2Bucket

    const result = await assetsService.hardDelete(db, r2, ids, TENANT)

    expect(result).toEqual({ deletedIds: [], r2Failures: [] })
  })

  it('deleteMany refuses an oversized soft-delete batch too', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `a${i}`)

    await expect(
      assetsService.deleteMany(db, {} as R2Bucket, ids, TENANT)
    ).rejects.toThrow(/100/)
    expect(mockRepo.deleteByIds).not.toHaveBeenCalled()
  })
})
