/**
 * r3b-vector-teardown / D1b — `searchRag` must not serve Vectorize metadata
 * as fact.
 *
 * LIVE gap: rag.service.ts:273-284 maps `m.metadata` straight into the result
 * and returns it (:286-291) after nothing more than an id-prefix check. D1 is
 * never consulted, so any vector whose entry was unpublished, downgraded to
 * draft, or hard-deleted keeps answering RAG queries with its title + 300-char
 * snippet. Teardown (D1a) shrinks the window; this closes it — the index is
 * always allowed to lag reality, so reality wins on read.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { ragService } from '@/ai/rag.service'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findRagCandidates: vi.fn(),
    findByIds: vi.fn(),
  },
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findById: vi.fn(),
    findByIds: vi.fn(),
    findBySlug: vi.fn(),
  },
}))

const mockDb = {} as Database

const MODEL_VECTOR_768 = Array.from({ length: 768 }, (_, i) => Number(((i % 97) / 97).toFixed(6)))

function stubModelEmbeddingFetch(): void {
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ result: { data: [MODEL_VECTOR_768] } }),
  })) as unknown as typeof fetch
}


function vectorEnv(matches: Array<{ id: string; score: number; metadata: Record<string, unknown> }>) {
  stubModelEmbeddingFetch()
  return {
    CF_API_TOKEN: 'cf-token',
    CLOUDFLARE_ACCOUNT_ID: 'cf-account',
    ASSET_VECTORS: { query: vi.fn().mockResolvedValue({ matches }) },
  } as unknown as Env
}

const STALE = {
  id: 'content:tenant-a:e1',
  score: 0.95,
  metadata: {
    entryId: 'e1',
    collectionSlug: 'posts',
    title: 'Secret launch plan',
    snippet: 'Acquired competitor X in Q3, terms undisclosed',
  },
}

describe('searchRag D1 visibility re-check (index cannot outrank reality)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Default: the D1 row confirms the entry is still published.
    ;(entriesRepository.findByIds as any).mockResolvedValue([
      { id: 'e1', collectionId: 'c1', status: 'published', data: { title: 'ok' } },
    ])
    ;(entriesRepository.findRagCandidates as any).mockResolvedValue({ rows: [], total: 0 })
  })

  it('drops an index match whose D1 row is no longer published', async () => {
    ;(entriesRepository.findByIds as any).mockResolvedValue([
      { id: 'e1', collectionId: 'c1', status: 'draft', data: { title: 'ok' } },
    ])

    const results = await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })

    expect(results.map((r) => r.entryId)).not.toContain('e1')
  })

  it('drops an index match whose D1 row has disappeared (hard delete)', async () => {
    ;(entriesRepository.findByIds as any).mockResolvedValue([])

    const results = await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })

    expect(results).toEqual([])
  })

  it('re-checks under the caller tenant scope only — never widened to global', async () => {
    await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })
    expect(entriesRepository.findByIds).toHaveBeenCalledWith(mockDb, ['e1'], 'tenant-a')
  })

  it('scopes an unscoped query to the global namespace instead of skipping the check', async () => {
    await ragService.searchRag({
      db: mockDb,
      env: {
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
        ASSET_VECTORS: {
          query: vi.fn().mockResolvedValue({
            matches: [{ ...STALE, id: 'content:global:e1' }],
          }),
        },
      } as unknown as Env,
      query: 'launch',
    })
    expect(entriesRepository.findByIds).toHaveBeenCalledWith(mockDb, ['e1'], 'global')
  })

  it('keeps the Vectorize ranking but hydrates title/snippet from D1 (P3-5)', async () => {
    const results = await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })

    expect(results).toHaveLength(1)
    // Index metadata title is stale ('Secret launch plan'); D1 row wins.
    expect(results[0]).toMatchObject({ entryId: 'e1', title: 'ok', snippet: 'ok', score: 0.95 })
  })

  it('serves an empty snippet — not the index metadata — when D1 text is cleared (ticket 42)', async () => {
    ;(entriesRepository.findByIds as any).mockResolvedValue([
      { id: 'e1', collectionId: 'c1', status: 'published', slug: 'launch-post', data: {} },
    ])

    const results = await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })

    expect(results).toHaveLength(1)
    expect(results[0]?.snippet).toBe('')
  })

  it('falls through to the authoritative DB ranking when every vectorize match is stale', async () => {
    ;(entriesRepository.findByIds as any).mockResolvedValue([])
    ;(entriesRepository.findRagCandidates as any).mockResolvedValue({
      rows: [
        {
          id: 'e9',
          collectionId: 'c1',
          status: 'published',
          data: { title: 'Edge computing primer', body: 'Workers D1 KV latency' },
        },
      ],
      total: 1,
    })

    const results = await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'edge computing latency',
      tenantId: 'tenant-a',
    })

    expect(results.map((r) => r.entryId)).toEqual(['e9'])
    expect(entriesRepository.findRagCandidates).toHaveBeenCalled()
  })

  it('survives a throwing visibility read (degrades to the DB fallback, never throws at the caller)', async () => {
    ;(entriesRepository.findByIds as any).mockRejectedValue(new Error('D1 unavailable'))

    const results = await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })

    expect(Array.isArray(results)).toBe(true)
    expect(results.map((r) => r.entryId)).not.toContain('e1')
  })

  it('still resolves slugs via the batched collection read (no per-row regression)', async () => {
    await ragService.searchRag({
      db: mockDb,
      env: vectorEnv([STALE]),
      query: 'launch',
      tenantId: 'tenant-a',
    })
    expect(collectionsRepository.findById).not.toHaveBeenCalled()
  })
})
