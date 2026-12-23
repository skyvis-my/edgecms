import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const mockRepo = {
  findByIdsIncludingDeleted: vi.fn(),
  deleteByIds: vi.fn(),
}
const mockGc = {
  enqueueKeys: vi.fn(async () => true),
  cancelKeys: vi.fn(async () => 0),
  markSentByKey: vi.fn(async () => {}),
  markFailedByKey: vi.fn(async () => {}),
}

vi.mock('../../assets/assets.repository', () => ({ assetsRepository: mockRepo }))
vi.mock('../../assets/r2-gc.repository', () => ({
  R2_GC_INTENT_MIN_AGE_MS: 0,
  r2GcRepository: mockGc,
  sweepR2GcOutbox: vi.fn(async () => ({ deleted: 0, failed: 0 })),
}))

const { assetsService } = (await import(`../../assets/assets.service`)) as any

describe('assetsService.hardDelete budget (R14 P1-12)', () => {
  const db = {} as Database
  const r2 = { delete: vi.fn(async () => {}) } as unknown as R2Bucket

  beforeEach(() => {
    vi.clearAllMocks()
    mockGc.enqueueKeys.mockResolvedValue(true)
    mockGc.markSentByKey.mockResolvedValue(undefined)
    mockGc.markFailedByKey.mockResolvedValue(undefined)
    ;(r2.delete as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
  })

  it('attempts at most ASSET_GC_DIRECT_DELETE_BUDGET R2 deletes per invocation', async () => {
    const assets = Array.from({ length: 30 }, (_, i) => ({
      id: `a${i + 1}`,
      tenantId: 't1',
      size: 100,
      originalKey: `tenants/t1/assets/a${i + 1}/original.jpg`,
      variants: [{ objectKey: `tenants/t1/assets/a${i + 1}/thumb.webp`, fileSize: 10 }],
    }))
    mockRepo.findByIdsIncludingDeleted.mockResolvedValue(assets)
    mockRepo.deleteByIds.mockResolvedValue(assets.map((a) => a.id))

    const result = await assetsService.hardDelete(
      db,
      r2,
      assets.map((a) => a.id),
      't1'
    )

    // 60 keys total; the durable budget caps in-request deletes at 48 and
    // leaves the remainder pending in the outbox for the GC cron.
    expect(result.deletedIds).toHaveLength(30)
    expect(result.r2Failures).toEqual([])
    expect(r2.delete).toHaveBeenCalledTimes(48)
    expect(mockGc.markSentByKey).toHaveBeenCalledTimes(48)
    expect(mockGc.enqueueKeys).toHaveBeenCalledTimes(1)
  })
})
