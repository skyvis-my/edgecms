/**
 * c4-ITEM4b (MEDIUM) — the aggregate TTL scan must not emit a NaN TTL.
 *
 * The nearest-transition scan filters with a LEXICOGRAPHIC `> now` compare
 * (ttl.service.ts:78 in SQL, :87 in JS), so any non-ISO string sorts ABOVE every
 * ISO timestamp and becomes the "nearest" candidate. `new Date(garbage)` is then
 * NaN, and computeBoundedTTL propagates it (Math.min/max with NaN is NaN) into
 * kv.service and the public cache headers. The legacy fallback branch already
 * guarded with Number.isNaN; this branch did not.
 *
 * Only the aggregate (`.limit`) branch is exercised here — the existing
 * ttl.service.test.ts harness drives the fallback branch.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

const { getNearestTransitionSeconds, computeDynamicTTL } = await import(
  `../../scheduling/ttl.service?bypass=${Date.now()}`
)
import { logger } from '@/observability/logger'
const mockLogger = logger as unknown as { warn: ReturnType<typeof vi.fn> }

const COLLECTION = 'col-1'

/**
 * Drizzle-shaped mock for the single aggregate round-trip:
 * select({nearestPublish, nearestUnpublish}).from(...).where(...).limit(1).
 */
function createAggregateDb(row: { nearestPublish: string | null; nearestUnpublish: string | null }) {
  const chain: Record<string, unknown> = {}
  chain.from = vi.fn().mockReturnValue(chain)
  chain.where = vi.fn().mockReturnValue(chain)
  chain.limit = vi.fn().mockResolvedValue([row])
  return { select: vi.fn().mockReturnValue(chain) }
}

describe('TTL aggregate scan rejects a NaN transition (c4 item 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('a garbage nearest value yields null, not NaN seconds', async () => {
    // 'zzz' sorts above any ISO string, so the lexicographic filter keeps it.
    const db = createAggregateDb({ nearestPublish: 'zzz-not-a-date', nearestUnpublish: null })

    const seconds = await getNearestTransitionSeconds(db as unknown as Database, COLLECTION)

    expect(seconds).toBeNull()
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'ttl_scan_invalid_transition_timestamp',
      expect.objectContaining({ collectionId: COLLECTION })
    )
  })

  it('computeDynamicTTL stays finite and falls back to the default TTL', async () => {
    const db = createAggregateDb({ nearestPublish: '2026-13-45T99:99:99Z', nearestUnpublish: null })

    const ttl = await computeDynamicTTL(db as unknown as Database, COLLECTION, 1800)

    expect(Number.isFinite(ttl)).toBe(true)
    expect(ttl).toBe(1800)
  })

  it('a valid ISO transition still produces its real TTL (no blanket nulling)', async () => {
    const publishAt = new Date(Date.now() + 300_000).toISOString()
    const db = createAggregateDb({ nearestPublish: publishAt, nearestUnpublish: null })

    const seconds = await getNearestTransitionSeconds(db as unknown as Database, COLLECTION)

    expect(seconds).not.toBeNull()
    expect(seconds as number).toBeGreaterThanOrEqual(290)
    expect(seconds as number).toBeLessThanOrEqual(305)
  })
})
