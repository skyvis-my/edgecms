import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const { computeDynamicTTL } = (await import(`../../scheduling/ttl.service`)) as any

describe('TTL Service', () => {
  const testCollectionId = 'test-collection-id'

  it('returns default TTL when no pending transitions exist', async () => {
    const mockDb = createChainableDb([])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBe(1800)
  })

  it('returns maximum TTL of 3600 when default exceeds max', async () => {
    const mockDb = createChainableDb([])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 7200)
    expect(ttl).toBe(3600)
  })

  it('honors imminent transitions below the 60s floor (R8 P2, SAAS r7 parity)', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() + 30 * 1000).toISOString()

    const mockDb = createChainableDb([{ publishAt, unpublishAt: null }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    // secondsUntilTransition ~30 < minTTL: effectiveMin drops to the 5s hard
    // minimum and the computed TTL is the transition distance itself.
    expect(ttl).toBeGreaterThanOrEqual(28)
    expect(ttl).toBeLessThanOrEqual(30)
  })

  it('returns computed TTL when transition is within default TTL window', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() + 300 * 1000).toISOString()

    const mockDb = createChainableDb([{ publishAt, unpublishAt: null }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBeGreaterThanOrEqual(290)
    expect(ttl).toBeLessThanOrEqual(305)
  })

  it('returns default TTL when transition is beyond default TTL window', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() + 7200 * 1000).toISOString()

    const mockDb = createChainableDb([{ publishAt, unpublishAt: null }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBe(1800) // Returns default, capped by max 3600
  })

  it('selects nearest transition when multiple pending transitions exist', async () => {
    const now = new Date()
    const publishAt1 = new Date(now.getTime() + 600 * 1000).toISOString() // 10 minutes
    const publishAt2 = new Date(now.getTime() + 180 * 1000).toISOString() // 3 minutes (nearest)
    const unpublishAt = new Date(now.getTime() + 1200 * 1000).toISOString() // 20 minutes

    const mockDb = createChainableDb([
      { publishAt: publishAt1, unpublishAt: null },
      { publishAt: publishAt2, unpublishAt: null },
      { publishAt: null, unpublishAt },
    ])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBeGreaterThanOrEqual(170)
    expect(ttl).toBeLessThanOrEqual(185)
  })

  it('considers both publish_at and unpublish_at transitions', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() + 600 * 1000).toISOString() // 10 minutes
    const unpublishAt = new Date(now.getTime() + 120 * 1000).toISOString() // 2 minutes (nearest)

    const mockDb = createChainableDb([{ publishAt, unpublishAt }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBeGreaterThanOrEqual(110)
    expect(ttl).toBeLessThanOrEqual(125)
  })

  it('ignores past transitions', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() - 3600 * 1000).toISOString() // 1 hour ago
    const unpublishAt = new Date(now.getTime() + 240 * 1000).toISOString() // 4 minutes from now

    const mockDb = createChainableDb([{ publishAt, unpublishAt }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBeGreaterThanOrEqual(230)
    expect(ttl).toBeLessThanOrEqual(245)
  })

  it('handles entries with only publish_at', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() + 450 * 1000).toISOString() // 7.5 minutes

    const mockDb = createChainableDb([{ publishAt, unpublishAt: null }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBeGreaterThanOrEqual(440)
    expect(ttl).toBeLessThanOrEqual(455)
  })

  it('handles entries with only unpublish_at', async () => {
    const now = new Date()
    const unpublishAt = new Date(now.getTime() + 360 * 1000).toISOString() // 6 minutes

    const mockDb = createChainableDb([{ publishAt: null, unpublishAt }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)
    expect(ttl).toBeGreaterThanOrEqual(350)
    expect(ttl).toBeLessThanOrEqual(365)
  })

  it('caps TTL at maximum of 3600 even when transition is far in future', async () => {
    const now = new Date()
    const publishAt = new Date(now.getTime() + 10 * 3600 * 1000).toISOString()

    const mockDb = createChainableDb([{ publishAt, unpublishAt: null }])
    const ttl = await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 5000)
    expect(ttl).toBe(3600) // Capped at maximum
  })

  it('does not couple transition scan to entry status in SQL predicate', async () => {
    const whereCalls: unknown[] = []
    const mockDb = createChainableDb([], whereCalls)
    await computeDynamicTTL(mockDb as unknown as Database, testCollectionId, 1800)

    expect(containsLiteral(whereCalls[0], 'scheduled')).toBe(false)
  })
})


function createChainableDb(
  entries: Array<{ publishAt: string | null; unpublishAt: string | null }>,
  whereCalls: unknown[] = []
) {
  const selectChainBase = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn((arg: unknown) => {
      whereCalls.push(arg)
      return selectChain
    }),
  }
  const selectChain = Object.assign(Promise.resolve(entries), selectChainBase)

  return {
    select: vi.fn().mockReturnValue(selectChain),
  }
}

function containsLiteral(value: unknown, literal: string, visited = new Set<unknown>()): boolean {
  if (value === literal) {
    return true
  }
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
    return false
  }
  if (visited.has(value)) {
    return false
  }
  visited.add(value)

  for (const child of Object.values(value as Record<string, unknown>)) {
    if (containsLiteral(child, literal, visited)) {
      return true
    }
  }

  return false
}
