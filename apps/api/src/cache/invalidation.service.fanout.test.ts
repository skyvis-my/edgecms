import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { getMetric, resetMetrics } from '@/observability/metrics'

const kvService = {
  incrementVersion: vi.fn(),
}
const snapshotService = {
  getSnapshotKeysByTags: vi.fn(),
  getSnapshotKeysByTag: vi.fn(),
}

vi.mock('./kv.service', () => ({ kvService }))
vi.mock('./snapshot.service', () => ({ snapshotService }))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn() },
}))

const { invalidateByTags, INVALIDATION_FANOUT_CONCURRENCY, INVALIDATION_FANOUT_WARN_AFTER } =
  await import(`./invalidation.service?bypass=${Date.now()}`)

const db = {} as Database
const kv = {} as KVNamespace

let inFlight = 0
let maxInFlight = 0
const warnEvents: Array<[string, Record<string, unknown>]> = []

function eventsFor(event: string): Array<Record<string, unknown>> {
  return warnEvents.filter(([message]) => message === event).map(([, context]) => context)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetMetrics()
  inFlight = 0
  maxInFlight = 0
  warnEvents.length = 0
  vi.spyOn(logger, 'warn').mockImplementation((message: string, context: Record<string, unknown> = {}) => {
    warnEvents.push([message, context])
  })
  kvService.incrementVersion.mockImplementation(async () => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    await Promise.resolve()
    await Promise.resolve()
    inFlight -= 1
    return 2
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function keysAcrossLocales(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `t1:snapshot:posts:locale${i}:list:1:20:${'h'.repeat(6)}`
  )
}

describe('invalidateByTags bounds its KV write fan-out', () => {
  it('exports the concurrency cap and the oversize threshold', () => {
    expect(Number.isInteger(INVALIDATION_FANOUT_CONCURRENCY)).toBe(true)
    expect(INVALIDATION_FANOUT_CONCURRENCY).toBeGreaterThan(0)
    expect(INVALIDATION_FANOUT_WARN_AFTER).toBeGreaterThan(INVALIDATION_FANOUT_CONCURRENCY)
  })

  it('never keeps more than the cap in flight for a wide tag index', async () => {
    const keys = keysAcrossLocales(120)
    snapshotService.getSnapshotKeysByTags.mockResolvedValue(keys)

    const result = await invalidateByTags(db, kv, ['collection:c1'])

    expect(maxInFlight).toBeLessThanOrEqual(INVALIDATION_FANOUT_CONCURRENCY)
    // Bounding concurrency must not drop work: every tuple still gets bumped.
    expect(kvService.incrementVersion).toHaveBeenCalledTimes(120)
    expect(result.invalidatedKeys.length).toBe(120)
  })

  it('warns and counts when a single invalidation sweeps an oversized index', async () => {
    snapshotService.getSnapshotKeysByTags.mockResolvedValue(
      keysAcrossLocales(INVALIDATION_FANOUT_WARN_AFTER + 20)
    )

    await invalidateByTags(db, kv, ['collection:c1'])

    const oversized = eventsFor('cache_invalidation_fanout_oversized')
    expect(oversized.length).toBe(1)
    const context = oversized[0] ?? {}
    expect(context.tuples).toBe(INVALIDATION_FANOUT_WARN_AFTER + 20)
    expect(context.tags).toBe(1)
    expect(getMetric('cache_invalidation_fanout_oversized_total', {})).toBeGreaterThanOrEqual(1)
  })

  it('stays quiet for a normal-width invalidation', async () => {
    snapshotService.getSnapshotKeysByTags.mockResolvedValue(keysAcrossLocales(3))

    await invalidateByTags(db, kv, ['collection:c1', 'entry:e1'])

    expect(eventsFor('cache_invalidation_fanout_oversized').length).toBe(0)
    expect(kvService.incrementVersion).toHaveBeenCalledTimes(3)
  })

  it('keeps invalidating remaining tuples when one increment fails', async () => {
    snapshotService.getSnapshotKeysByTags.mockResolvedValue(keysAcrossLocales(6))
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {})
    kvService.incrementVersion.mockRejectedValueOnce(new Error('kv write refused'))

    const result = await invalidateByTags(db, kv, ['collection:c1'])

    expect(kvService.incrementVersion).toHaveBeenCalledTimes(6)
    expect(result.invalidatedKeys.length).toBe(5)
    errorSpy.mockRestore()
  })
})
