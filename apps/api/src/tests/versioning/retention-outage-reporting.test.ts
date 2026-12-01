/**
 * Lane μ2, Defect 1 (High within class): a retention outage must not be reported
 * as a named benign cause.
 *
 * `enforceRetention` wrapped the entry lookup and the version-metadata load in bare
 * `catch { return { deleted: 0, kept: 0, reason: <benign diagnosis> } }`. A D1 outage
 * or a permission failure therefore produced the MOST convincing possible false
 * negative: zero work plus a specific diagnosis that never happened
 * ('Entry not found' / 'No versions to clean up'). Retention is what bounds
 * entry_versions growth and cost, so an operator trusting that reason stops looking.
 *
 * Three cases must be distinguishable:
 *   1. the row genuinely does not exist      → 'Entry not found', inconclusive absent
 *   2. tenant scope missing/blank            → programming error, NOT 'not found'
 *                                              (entries.repository.ts resolveTenantScope THROWS)
 *   3. the read failed (outage/permission)   → distinct reason + inconclusive tag
 *
 * Asymmetry is the invariant: "could not do the work" must never look like
 * "there was no work to do".
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findVersions: vi.fn(),
    findVersionMetadata: vi.fn(),
  },
}))

const { retentionService, isRetentionInconclusive, RETENTION_INCONCLUSIVE_REASON } =
  await import(`../../versioning/retention.service?bypass=${Date.now()}`)
// Imported WITHOUT a cache-buster so getMetric reads the same module instance the service
// increments; a second `?bypass=` copy would read a different counters Map.
const { getMetric } = await import('@/observability/metrics')

import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'

const repo = entriesRepository as unknown as Record<string, ReturnType<typeof vi.fn>>

// A fresh delete-chain db per test: the throwing-DELETE case replaces db.delete, and
// vi.clearAllMocks does not restore it, which would poison later tests sharing the handle.
let db: Database

beforeEach(() => {
  db = { delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) } as unknown as Database
})

function makeVersions(count: number, ageDays = 0) {
  const createdAt = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString()
  return Array.from({ length: count }, (_, i) => ({
    id: `v${i + 1}`,
    entryId: 'e1',
    version: i + 1,
    createdBy: null,
    createdAt,
  }))
}

describe('retention outage reporting (lane μ2 defect 1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // --- Case 3: the read itself failed -------------------------------------

  it('reports a failing entry read as inconclusive, never as "Entry not found"', async () => {
    repo.findById!.mockRejectedValue(new Error('D1 connection closed'))

    const result = await retentionService.enforceRetention(db, 'e1', {}, 't1')

    expect(result.deleted).toBe(0)
    expect(result.kept).toBe(0)
    // RED against current code: the catch returns exactly 'Entry not found'.
    expect(result.reason).not.toContain('not found')
    expect(result.inconclusive).toBe(true)
    expect(isRetentionInconclusive(result)).toBe(true)
    expect(result.reason).toContain('D1 connection closed')
  })

  it('reports a failing version-metadata read as inconclusive, never as "No versions to clean up"', async () => {
    repo.findById!.mockResolvedValue({ id: 'e1', version: 3 })
    repo.findVersionMetadata!.mockRejectedValue(new Error('no such table: entry_versions'))

    const result = await retentionService.enforceRetention(db, 'e1', { maxAgeDays: 90 }, 't1')

    expect(result.deleted).toBe(0)
    // RED against current code: this is the literal string the old catch returned.
    expect(result.reason).not.toBe('No versions to clean up')
    expect(result.inconclusive).toBe(true)
    expect(isRetentionInconclusive(result)).toBe(true)
    expect(db.delete).not.toHaveBeenCalled()
  })

  it('tags a throwing DELETE as inconclusive instead of letting it vanish into deferred work', async () => {
    // The old code only guarded the two reads; a DELETE failure rejected, and every
    // caller hands the promise to scheduleDeferredWork, which swallows the rejection
    // into a generic 'deferred_work_failed' warn — indistinguishable from any other
    // background task failing, and with no retention-shaped result at all.
    repo.findById!.mockResolvedValue({ id: 'e1', version: 2 })
    // v2 is current (protected); v1 is 200 days old and prunable, so the DELETE runs.
    repo.findVersionMetadata!.mockResolvedValue(makeVersions(2, 200))
    db.delete = vi.fn(() => ({
      where: vi.fn().mockRejectedValue(new Error('D1 busy')),
    })) as unknown as Database['delete']

    const result = await retentionService.enforceRetention(db, 'e1', { maxAgeDays: 90 }, 't1')

    expect(result.deleted).toBe(0)
    expect(result.kept).toBe(2)
    expect(result.inconclusive).toBe(true)
    expect(isRetentionInconclusive(result)).toBe(true)
    expect(result.reason).toContain('D1 busy')
  })

  it('exports a reusable inconclusive predicate for callers that cannot edit this file', () => {
    // The signal is the tag, not the prose: a caller must be able to tell "inconclusive"
    // from a benign zero even when both carry the same leading words.
    expect(
      isRetentionInconclusive({ deleted: 0, kept: 0, inconclusive: true, reason: RETENTION_INCONCLUSIVE_REASON })
    ).toBe(true)
    expect(isRetentionInconclusive({ deleted: 0, kept: 0, reason: RETENTION_INCONCLUSIVE_REASON })).toBe(
      false
    )
    expect(isRetentionInconclusive({ deleted: 0, kept: 0, reason: 'Entry not found' })).toBe(false)
    expect(isRetentionInconclusive(undefined)).toBe(false)
    expect(isRetentionInconclusive(null)).toBe(false)
    expect(isRetentionInconclusive({ reason: 'x' })).toBe(false)
  })

  // --- Case 2: missing scope is a programming error -----------------------

  it('separates a blank tenant scope from a missing row', async () => {
    // resolveTenantScope throws on falsy tenantId, so a throw whose message names the
    // scope contract is OUR bug, not an outage and not an absent entry.
    repo.findById!.mockImplementation(async (_d: unknown, _id: string, tenantId?: string) => {
      if (!tenantId) throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
      return undefined
    })

    const result = await retentionService.enforceRetention(db, 'e1', { maxVersions: 5 })

    expect(result.deleted).toBe(0)
    expect(db.delete).not.toHaveBeenCalled()
    // RED against current code: reported as 'Entry not found'.
    expect(result.reason).not.toBe('Entry not found')
    expect(result.inconclusive).toBe(true)
    expect(result.reason).toContain('Tenant scope is required')
  })

  // --- Case 1: genuine absence stays benign -------------------------------

  it('keeps a genuine missing row a benign, non-inconclusive result', async () => {
    repo.findById!.mockResolvedValue(undefined)

    const result = await retentionService.enforceRetention(db, 'e1', {}, 't1')

    expect(result.reason).toBe('Entry not found')
    expect(result.inconclusive).toBeUndefined()
    expect(isRetentionInconclusive(result)).toBe(false)
  })

  it('keeps a genuinely empty version set benign and non-inconclusive', async () => {
    repo.findById!.mockResolvedValue({ id: 'e1', version: 3 })
    repo.findVersionMetadata!.mockResolvedValue([])

    const result = await retentionService.enforceRetention(db, 'e1', {}, 't1')

    expect(result.reason).toBe('No versions to clean up')
    expect(result.inconclusive).toBeUndefined()
    expect(isRetentionInconclusive(result)).toBe(false)
  })

  it('leaves a successful prune untagged', async () => {
    repo.findById!.mockResolvedValue({ id: 'e1', version: 60 })
    repo.findVersionMetadata!.mockResolvedValue(makeVersions(60))

    const result = await retentionService.enforceRetention(db, 'e1', { maxVersions: 5 }, 't1')

    expect(result.deleted).toBe(54)
    expect(result.inconclusive).toBeUndefined()
  })

  // --- observability ------------------------------------------------------

  it('counts and logs each inconclusive stage with actionable context', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const before = getMetric('version_retention_inconclusive_total', { stage: 'entry_lookup' })

      repo.findById!.mockRejectedValue(new Error('D1 timeout'))
      await retentionService.enforceRetention(db, 'e-observe', {}, 'tenant-observe')

      expect(getMetric('version_retention_inconclusive_total', { stage: 'entry_lookup' })).toBe(
        before + 1
      )
      // logger.emit writes the whole entry as one single-line JSON string to console.warn,
      // so assert on that line rather than a context object argument.
      const lines = warnSpy.mock.calls.map((c) => String(c[0]))
      const hit = lines.find((l) => l.includes('retention_inconclusive'))
      expect(hit).toBeDefined()
      expect(hit).toContain('e-observe')
      expect(hit).toContain('tenant-observe')
      expect(hit).toContain('D1 timeout')
    } finally {
      warnSpy.mockRestore()
    }
  })
})
