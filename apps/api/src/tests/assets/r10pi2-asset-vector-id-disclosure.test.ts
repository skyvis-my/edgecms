/**
 * ROUND 10 / LANE pi2 — DEFECT 2 (Medium)
 *
 * `assets.service.ts#semanticSearch` mapped Vectorize matches with
 * `match.id.split(':').pop()` — no guard. Lane upsilon (r10u-F4) then added prefix
 * filtering INSIDE `searchAssetVectorIds` (`content:`-prefixed matches are discarded
 * and logged as `asset_vector_cross_type_matches_discarded`), but top-K is NOT
 * over-fetched, so the caller can be handed fewer than `topK` asset ids and simply
 * proceeds — semantic recall drops below what the caller asked for, unreported.
 *
 * `vector-search.ts` is that lane's file, so everything fixed here is CALLER-side:
 *  H1 an id that is not provably `${tenantScope}:${assetId}` is REJECTED loudly, never
 *     guessed. Pre-fix, `content:t1:e9`.split(':').pop() === 'e9' handed an ENTRY id to
 *     assetsRepository.findByIds — a wrong id, treated as a missing asset.
 *  H2 the short candidate count (fewer ids than the topK actually requested) is recorded.
 *  H3 ids the vector index vouched for but the asset table cannot resolve still consume
 *     top-K slots; that loss is now named instead of silently shrinking the result set.
 *  H4 well-formed ids keep working (no recall regression from the stricter parser).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { getMetric } from '@/observability/metrics'

vi.mock('../../assets/vector-search', () => ({
  indexAssetVector: vi.fn(async () => undefined),
  removeAssetVectors: vi.fn(async () => undefined),
  searchAssetVectorIds: vi.fn(async () => [] as Array<{ id: string; score?: number }>),
}))

vi.mock('../../assets/assets.repository', () => ({
  assetsRepository: {
    findByIds: vi.fn(async () => [] as unknown[]),
    searchByTerm: vi.fn(async () => [] as unknown[]),
  },
}))

import { searchAssetVectorIds } from '../../assets/vector-search'
import { assetsRepository } from '../../assets/assets.repository'
import { assetsService } from '../../assets/assets.service'

const TENANT = 'tenant-acme'
const ASSET_1 = '11111111-1111-4111-8111-111111111111'
const ASSET_2 = '22222222-2222-4222-8222-222222222222'
const ENTRY_1 = '33333333-3333-4333-8333-333333333333'

const mockSearch = searchAssetVectorIds as unknown as ReturnType<typeof vi.fn>
const mockFindByIds = assetsRepository.findByIds as unknown as ReturnType<typeof vi.fn>
const mockSearchByTerm = assetsRepository.searchByTerm as unknown as ReturnType<typeof vi.fn>

const workerEnv = { ASSET_VECTORS: {}, DB: {} } as never

let logLines: string[] = []
const orig = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error }
beforeEach(() => {
  logLines = []
  const capture = (...a: unknown[]) => {
    logLines.push(a.map((x) => String(x)).join(' '))
  }
  console.log = capture
  console.info = capture
  console.debug = capture
  console.warn = capture
  console.error = capture
  vi.clearAllMocks()
})
afterEach(() => {
  console.log = orig.log
  console.info = orig.info
  console.debug = orig.debug
  console.warn = orig.warn
  console.error = orig.error
})

function script(matches: Array<{ id: string; score?: number }>) {
  mockSearch.mockImplementation(async () => matches)
}

function asset(id: string) {
  return {
    id,
    tenantId: TENANT,
    filename: `${id}.jpg`,
    mimeType: 'image/jpeg',
    size: 1,
    originalKey: `tenants/acme/assets/${id}/original/${id}.jpg`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    variants: [],
  }
}

const idsGivenToRepo = () =>
  (mockFindByIds.mock.calls[0]?.[1] ?? []) as string[]

describe('H1 — unparsable vector ids fail loudly instead of being guessed', () => {
  it('a content-namespaced id never reaches findByIds as an entry id', async () => {
    script([
      { id: `${TENANT}:${ASSET_1}`, score: 0.9 },
      { id: `content:${TENANT}:${ENTRY_1}`, score: 0.8 },
    ])
    mockFindByIds.mockResolvedValue([asset(ASSET_1)])
    const before = getMetric('asset_vector_id_unparsable_total', { reason: 'unparsable' })

    await assetsService.semanticSearch({} as Database, { query: 'holiday' }, TENANT, workerEnv)

    // Pre-fix this call received ENTRY_1 alongside ASSET_1.
    expect(idsGivenToRepo()).not.toContain(ENTRY_1)
    expect(idsGivenToRepo()).toContain(ASSET_1)
    expect(getMetric('asset_vector_id_unparsable_total', { reason: 'unparsable' })).toBe(before + 1)
    expect(logLines.some((l) => l.includes('asset_vector_unparsable_id'))).toBe(true)
  })

  it('an id whose last colon-segment is a plausible uuid is still rejected', async () => {
    // Three segments without the content: discriminator — the shape the old
    // `.split(':').pop()` resolved to a guessed asset id with no guard at all.
    script([{ id: `legacy:${TENANT}:${ASSET_2}`, score: 0.7 }])
    mockFindByIds.mockResolvedValue([])

    await assetsService.semanticSearch({} as Database, { query: 'holiday' }, TENANT, workerEnv)

    expect(mockFindByIds).not.toHaveBeenCalled()
    expect(logLines.some((l) => l.includes('asset_vector_unparsable_id'))).toBe(true)
  })

  it('an empty or non-string id is rejected, not filtered into a blank query', async () => {
    script([{ id: '', score: 0.5 }, { id: `${TENANT}:`, score: 0.5 }])
    mockFindByIds.mockResolvedValue([])

    const out = await assetsService.semanticSearch(
      {} as Database,
      { query: 'holiday' },
      TENANT,
      workerEnv
    )

    expect(mockFindByIds).not.toHaveBeenCalled()
    expect(out).toEqual([])
    expect(logLines.some((l) => l.includes('asset_vector_unparsable_id'))).toBe(true)
  })
})

describe('H2 — the short candidate count is recorded', () => {
  it('fewer candidates than the requested topK increments the shortfall metric', async () => {
    // limit 20 => topK = max(20*2, 20) = 40; the index answers with 3.
    script([
      { id: `${TENANT}:${ASSET_1}`, score: 0.9 },
      { id: `${TENANT}:${ASSET_2}`, score: 0.8 },
    ])
    mockFindByIds.mockResolvedValue([asset(ASSET_1), asset(ASSET_2)])
    mockSearchByTerm.mockResolvedValue([])
    const before = getMetric('asset_vector_candidate_shortfall_total', { reason: 'below_topk' })

    await assetsService.semanticSearch({} as Database, { query: 'holiday' }, TENANT, workerEnv)

    expect(mockSearch.mock.calls[0]?.[1]).toEqual({ query: 'holiday', topK: 40 })
    expect(getMetric('asset_vector_candidate_shortfall_total', { reason: 'below_topk' })).toBe(
      before + 1
    )
  })

  it('no shortfall is recorded when the index delivers the requested topK', async () => {
    const full = Array.from({ length: 20 }, (_, i) => ({
      id: `${TENANT}:aaaaaaaa00004000800000000000000${String(i).padStart(2, '0').slice(-2)}`,
      score: 0.5,
    }))
    script(full)
    mockFindByIds.mockResolvedValue(full.map((m) => asset(m.id.slice(TENANT.length + 1))))
    mockSearchByTerm.mockResolvedValue([])
    const before = getMetric('asset_vector_candidate_shortfall_total', { reason: 'below_topk' })

    await assetsService.semanticSearch(
      {} as Database,
      { query: 'holiday', limit: 10 },
      TENANT,
      workerEnv
    )

    expect(mockSearch.mock.calls[0]?.[1]).toEqual({ query: 'holiday', topK: 20 })
    expect(getMetric('asset_vector_candidate_shortfall_total', { reason: 'below_topk' })).toBe(
      before
    )
  })
})

describe('H3 — top-K slots lost to unresolvable ids are named', () => {
  it('ids the vector index returned but the asset table cannot resolve are logged', async () => {
    script([
      { id: `${TENANT}:${ASSET_1}`, score: 0.9 },
      { id: `${TENANT}:${ASSET_2}`, score: 0.85 },
    ])
    // ASSET_2 has a vector but no row: an orphan/stale index entry eating a slot.
    mockFindByIds.mockResolvedValue([asset(ASSET_1)])
    mockSearchByTerm.mockResolvedValue([])
    const before = getMetric('asset_vector_candidate_shortfall_total', { reason: 'unresolved_id' })

    const out = await assetsService.semanticSearch(
      {} as Database,
      { query: 'holiday' },
      TENANT,
      workerEnv
    )

    expect(out.map((a) => a.id)).toEqual([ASSET_1])
    expect(getMetric('asset_vector_candidate_shortfall_total', { reason: 'unresolved_id' })).toBe(
      before + 1
    )
    expect(logLines.some((l) => l.includes('asset_vector_unresolved_id'))).toBe(true)
  })
})

describe('H4 — well-formed ids keep working', () => {
  it('parses scope:assetId, keeps the score mapping and the vector order', async () => {
    script([
      { id: `${TENANT}:${ASSET_1}`, score: 0.91 },
      { id: `${TENANT}:${ASSET_2}`, score: 0.42 },
    ])
    mockFindByIds.mockResolvedValue([asset(ASSET_1), asset(ASSET_2)])
    mockSearchByTerm.mockResolvedValue([])

    const out = await assetsService.semanticSearch(
      {} as Database,
      { query: 'holiday', limit: 2 },
      TENANT,
      workerEnv
    )

    expect(out.map((a) => a.id)).toEqual([ASSET_1, ASSET_2])
    expect(out[0]?.semanticScore).toBe(0.91)
    expect(out[1]?.semanticScore).toBe(0.42)
    expect(logLines.some((l) => l.includes('asset_vector_unparsable_id'))).toBe(false)
    expect(logLines.some((l) => l.includes('asset_vector_unresolved_id'))).toBe(false)
  })

  it('the literal global scope parses like any other scope', async () => {
    script([{ id: `global:${ASSET_1}`, score: 0.6 }])
    mockFindByIds.mockResolvedValue([asset(ASSET_1)])

    const out = await assetsService.semanticSearch(
      {} as Database,
      { query: 'holiday' },
      undefined,
      workerEnv
    )

    expect(out.map((a) => a.id)).toEqual([ASSET_1])
  })
})
