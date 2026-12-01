/**
 * ROUND 6 / LANE R6-R — D3: producer-side compensation in hardDelete.
 *
 * hardDelete writes the durable GC intent BEFORE the destructive commit
 * (r4f3-harddelete-bounds.test.ts pins that order and it is correct). But when
 * `assetsRepository.deleteByIds` then throws, or commits fewer rows than the
 * keys enqueued, the ledger is left holding pending intents for assets whose
 * rows are still LIVE — which is precisely how the sweep ends up deleting a
 * reachable object.
 *
 * Fix shape: cancel the intents for keys whose rows survived, best-effort.
 *
 * HONEST LIMIT (do not read this file as proof the window is closed): a Worker
 * invocation aborted BETWEEN the two awaits bypasses any try/catch, so no
 * producer-side code can compensate for it. The reclaim-side live-row guard in
 * sweepR2GcOutbox is the real protection; this is defence in depth for the
 * throw path, which try/catch CAN see.
 *
 * The repository is mocked (so the failure can be injected at exactly the
 * right await) while the r2_gc_outbox ledger runs on the REAL SQLite harness,
 * so "the intent is gone" is row state, not a spy.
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

const { assetsService } = await import(`../../assets/assets.service?bypass=${Date.now()}`)

const mockRepo = assetsRepository as unknown as {
  findByIdsIncludingDeleted: ReturnType<typeof vi.fn>
  deleteByIds: ReturnType<typeof vi.fn>
}

const TENANT = 'tenant-acme'
const SURVIVOR_KEY = 'tenants/acme/assets/a0/original/photo.jpg'
const COMMITTED_KEY = 'tenants/acme/assets/a1/original/photo.jpg'

function assetRow(id: string, originalKey: string) {
  return { id, tenantId: TENANT, originalKey, variants: [] }
}

let harness: RealD1Harness
let db: Database
let warnSpy: ReturnType<typeof vi.spyOn>

async function pendingKeys(): Promise<string[]> {
  const r = await harness.execute(
    "SELECT object_key FROM r2_gc_outbox WHERE status = 'pending' ORDER BY object_key"
  )
  return r.rows.map((row) => String(row[0]))
}

async function allRows(): Promise<Array<{ object_key: string; status: string }>> {
  const r = await harness.execute(
    'SELECT object_key, status FROM r2_gc_outbox ORDER BY object_key'
  )
  return r.rows.map((row) => ({ object_key: String(row[0]), status: String(row[1]) }))
}

function warnEvents(): Array<{ message?: string; [k: string]: unknown }> {
  return warnSpy.mock.calls.map((call: unknown[]) => {
    try {
      return JSON.parse(String(call[0])) as { message?: string }
    } catch {
      return {}
    }
  })
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  vi.clearAllMocks()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
  harness?.close()
})

describe('hardDelete compensates the durable intent when the commit fails', () => {
  it('cancelles every intent when deleteByIds throws, and still rethrows', async () => {
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce([assetRow('a0', SURVIVOR_KEY)])
    mockRepo.deleteByIds.mockRejectedValueOnce(new Error('D1 commit failed'))

    await expect(
      assetsService.hardDelete(db, {} as R2Bucket, ['a0'], TENANT)
    ).rejects.toThrow('D1 commit failed')

    // The rows are all still live, so nothing may remain claimable.
    expect(await pendingKeys()).toEqual([])
    const after = await allRows()
    expect(after).toHaveLength(1)
    expect(after[0]?.status).not.toBe('pending')

    const comp = warnEvents().filter((e) => e.message === 'r2_gc_intent_compensation')
    expect(comp.length).toBeGreaterThan(0)
    expect(String(comp[0]?.tenantId)).toBe(TENANT)
  })

  it('keeps the committed keys’ intents and cancels only the survivors', async () => {
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce([
      assetRow('a0', SURVIVOR_KEY),
      assetRow('a1', COMMITTED_KEY),
    ])
    // Partial commit: a1's row is gone, a0's row survived the aborted batch.
    mockRepo.deleteByIds.mockResolvedValueOnce(['a1'])
    const r2 = { delete: vi.fn(async () => undefined) } as unknown as R2Bucket

    const result = await assetsService.hardDelete(db, r2, ['a0', 'a1'], TENANT)

    // a1 really is deleted → its intent stays OWNED by the delete path, never
    // cancelled. It was attempted in-request and finalised 'sent'; had the
    // budget deferred it, it would still be 'pending'. Either way it must not
    // end up in the cancelled state the survivor gets.
    const after = await allRows()
    const committed = after.find((row) => row.object_key === COMMITTED_KEY)
    const survivor = after.find((row) => row.object_key === SURVIVOR_KEY)
    expect(committed?.status).not.toBe('cancelled')
    expect(survivor?.status).toBe('cancelled')
    // Nothing live-keyed remains claimable for the sweeper.
    expect(await pendingKeys()).toEqual([])
    // Caller-visible behaviour is unchanged from what the suite pins.
    expect(result.deletedIds).toEqual(['a1'])
    expect(result.r2Failures).toEqual([])
    // Only the committed key is touched in R2 — the survivor keeps its bytes.
    expect(r2.delete).toHaveBeenCalledTimes(1)
    expect(r2.delete).toHaveBeenCalledWith(COMMITTED_KEY)
    expect(r2.delete).not.toHaveBeenCalledWith(SURVIVOR_KEY)
  })

  it('does not swallow a compensation failure: the caller still sees the commit error', async () => {
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce([assetRow('a0', SURVIVOR_KEY)])
    mockRepo.deleteByIds.mockRejectedValueOnce(new Error('D1 commit failed'))
    const cancelSpy = vi
      .spyOn(r2GcRepository, 'cancelKeys')
      .mockRejectedValueOnce(new Error('ledger unavailable'))

    await expect(
      assetsService.hardDelete(db, {} as R2Bucket, ['a0'], TENANT)
    ).rejects.toThrow('D1 commit failed')

    expect(cancelSpy).toHaveBeenCalledTimes(1)
    cancelSpy.mockRestore()
  })

  it('leaves the intent alone when enqueue never became durable', async () => {
    mockRepo.findByIdsIncludingDeleted.mockResolvedValueOnce([assetRow('a0', SURVIVOR_KEY)])
    mockRepo.deleteByIds.mockRejectedValueOnce(new Error('D1 commit failed'))
    const enqueueSpy = vi.spyOn(r2GcRepository, 'enqueueKeys').mockResolvedValue(false)
    const cancelSpy = vi.spyOn(r2GcRepository, 'cancelKeys').mockResolvedValue(0)

    await expect(
      assetsService.hardDelete(db, {} as R2Bucket, ['a0'], TENANT)
    ).rejects.toThrow('D1 commit failed')

    expect(cancelSpy).not.toHaveBeenCalled()
    enqueueSpy.mockRestore()
    cancelSpy.mockRestore()
  })
})
