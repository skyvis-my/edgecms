/**
 * r10u F3 — a transient Cloudflare AI failure must not be written into the real
 * Vectorize index as if it were a model embedding.
 *
 * `getEmbedding` had two indistinguishable outcomes: it returned a vector, or it
 * returned a vector. When `CF_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` were set, a
 * non-ok response (the `if (response.ok)` branch had no else) and a thrown fetch
 * (bare `catch {}`) both fell through to `createDeterministicEmbedding` — a
 * character-hash bag the source itself documents as "a deterministic MOCK embedding
 * for tests / environments without Workers AI". Because that mock is
 * EMBEDDING_DIMENSION-shaped and normalized, `indexPublishedEntry` upserted it into
 * the same production index alongside genuine model vectors and returned `true`.
 * One AI 429 during a publish therefore silently overwrote a good vector, and
 * `searchRag` then returned arbitrary neighbours with confident 4-decimal scores.
 *
 * The fix is provenance honesty, not a new fallback: "not configured" keeps the
 * deterministic vector (rag.service.test.ts:105-137 pins it and it is the documented
 * design), "configured but the call failed" returns `null` so the caller can skip.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { getEmbedding, ragService } from '@/ai/rag.service'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn(), findRagCandidates: vi.fn() },
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findById: vi.fn(), findByIds: vi.fn(), findBySlug: vi.fn() },
}))

import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'

const MODEL_VECTOR = Array.from({ length: 768 }, (_, i) => Number(((i % 97) / 97).toFixed(6)))

const originalFetch = globalThis.fetch

function configuredEnv(
  overrides: { ASSET_VECTORS?: Record<string, unknown> } = {}
): Env {
  return {
    CF_API_TOKEN: 'cf-token',
    CLOUDFLARE_ACCOUNT_ID: 'cf-account',
    ...overrides,
  } as unknown as Env
}

function mockFetch(handler: () => Promise<unknown>): void {
  globalThis.fetch = vi.fn(handler) as unknown as typeof fetch
}

function publishedEntry(id = 'entry-published'): void {
  ;(entriesRepository.findById as any).mockResolvedValue({
    id,
    collectionId: 'articles',
    slug: 'building-edge-cms',
    status: 'published',
    data: { title: 'Building Edge CMS', body: 'Deep dive into D1 and KV' },
  })
  ;(collectionsRepository.findById as any).mockResolvedValue({ id: 'articles', slug: 'articles' })
}

describe('getEmbedding provenance (r10u F3)', () => {
  const mockDb = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    // Never let a stubbed-out path reach the real Cloudflare API from a test.
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new Error('unstubbed network call in test')) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  describe('unconfigured env keeps the documented deterministic fallback', () => {
    it('returns a deterministic 768-d vector when there are no credentials', async () => {
      const vector = await getEmbedding({ ASSET_VECTORS: {} } as unknown as Env, 'x')
      expect(vector).toHaveLength(768)
    })

    it('returns the deterministic vector when env is undefined', async () => {
      const vector = await getEmbedding(undefined, 'EdgeCMS Cloudflare Workers')
      expect(vector).toHaveLength(768)
      expect(vector).toEqual(await getEmbedding(undefined, 'EdgeCMS Cloudflare Workers'))
    })
  })

  describe('configured env reports failure instead of laundering it', () => {
    it('returns null when the AI endpoint answers non-ok (e.g. 429)', async () => {
      mockFetch(async () => ({ ok: false, status: 429 } as unknown as Response))
      const vector = await getEmbedding(configuredEnv(), 'hello world')
      expect(vector).toBeNull()
    })

    it('returns null when the fetch itself rejects (network / subrequest failure)', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('Connection reset')) as unknown as typeof fetch
      const vector = await getEmbedding(configuredEnv(), 'hello world')
      expect(vector).toBeNull()
    })

    it('returns null when the response is ok but carries no usable vector', async () => {
      mockFetch(async () =>
        ({ ok: true, json: async () => ({ result: { data: [] } }) }) as unknown as Response
      )
      const vector = await getEmbedding(configuredEnv(), 'hello world')
      expect(vector).toBeNull()
    })

    it('returns the MODEL vector verbatim on success (not a re-hash)', async () => {
      mockFetch(async () =>
        ({ ok: true, json: async () => ({ result: { data: [MODEL_VECTOR] } }) }) as unknown as Response
      )
      const vector = await getEmbedding(configuredEnv(), 'hello world')
      expect(vector).toEqual(MODEL_VECTOR)
      expect(vector).not.toEqual(await getEmbedding(undefined, 'hello world'))
    })
  })

  describe('indexPublishedEntry refuses to write an unproven vector', () => {
    it('skips the upsert and returns false on a transient AI failure', async () => {
      publishedEntry()
      const upsert = vi.fn()
      const env = configuredEnv({ ASSET_VECTORS: { upsert } })
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('AI unavailable')) as unknown as typeof fetch

      const indexed = await ragService.indexPublishedEntry(mockDb, env, 'entry-published', 'tenant-1')

      expect(indexed).toBe(false)
      expect(upsert).not.toHaveBeenCalled()
    })

    it('skips the upsert on a non-ok response and cannot overwrite a good vector', async () => {
      publishedEntry()
      const upsert = vi.fn()
      const env = configuredEnv({ ASSET_VECTORS: { upsert } })
      mockFetch(async () => ({ ok: false, status: 503 } as unknown as Response))

      const indexed = await ragService.indexPublishedEntry(mockDb, env, 'entry-published', 'tenant-1')

      expect(indexed).toBe(false)
      expect(upsert).not.toHaveBeenCalled()
    })

    it('upserts the model vector and returns true on success', async () => {
      publishedEntry()
      const upsert = vi.fn().mockResolvedValue({})
      const env = configuredEnv({ ASSET_VECTORS: { upsert } })
      mockFetch(async () =>
        ({ ok: true, json: async () => ({ result: { data: [MODEL_VECTOR] } }) }) as unknown as Response
      )

      const indexed = await ragService.indexPublishedEntry(mockDb, env, 'entry-published', 'tenant-1')

      expect(indexed).toBe(true)
      expect(upsert).toHaveBeenCalledTimes(1)
      const written = upsert.mock.calls[0]![0] as Array<{ id: string; values: number[] }>
      expect(written[0]!.id).toBe('content:tenant-1:entry-published')
      expect(written[0]!.values).toEqual(MODEL_VECTOR)
    })

    it('refuses to index the deterministic vector when AI is simply not configured (ticket 5)', async () => {
      publishedEntry()
      const upsert = vi.fn().mockResolvedValue({})
      const env = { ASSET_VECTORS: { upsert } } as unknown as Env

      const indexed = await ragService.indexPublishedEntry(mockDb, env, 'entry-published', 'tenant-1')

      // Provenance: a hash stand-in must never enter the shared live index,
      // even when it is the only embedding an unconfigured env can produce.
      // DB hash-vs-hash search (searchRag fallback) still covers retrieval.
      expect(indexed).toBe(false)
      expect(upsert).not.toHaveBeenCalled()
    })
  })

  describe('searchRag degrades without trusting a failed embedding', () => {
    it('does not query the index with a null vector and falls back to DB ranking', async () => {
      const vectorQuery = vi.fn().mockResolvedValue({ matches: [] })
      const env = configuredEnv({ ASSET_VECTORS: { query: vectorQuery } })
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('AI unavailable')) as unknown as typeof fetch
      ;(entriesRepository.findRagCandidates as any).mockResolvedValue({
        rows: [
          {
            id: 'post-alpha',
            collectionId: 'articles',
            status: 'published',
            data: { title: 'Cloudflare Edge Performance', body: 'sub-millisecond cold starts' },
          },
        ],
      })

      const results = await ragService.searchRag({
        db: mockDb,
        env,
        query: 'edge performance',
        tenantId: 'tenant-1',
        limit: 3,
      })

      expect(vectorQuery).not.toHaveBeenCalled()
      expect(results.length).toBeGreaterThan(0)
      expect(results[0]!.entryId).toBe('post-alpha')
    })

    it('still queries the index when the embedding succeeds', async () => {
      const vectorQuery = vi.fn().mockResolvedValue({ matches: [] })
      const env = configuredEnv({ ASSET_VECTORS: { query: vectorQuery } })
      mockFetch(async () =>
        ({ ok: true, json: async () => ({ result: { data: [MODEL_VECTOR] } }) }) as unknown as Response
      )
      ;(entriesRepository.findRagCandidates as any).mockResolvedValue({ rows: [] })

      await ragService.searchRag({
        db: mockDb,
        env,
        query: 'edge performance',
        tenantId: 'tenant-1',
        limit: 3,
      })

      expect(vectorQuery).toHaveBeenCalledTimes(1)
      expect(vectorQuery.mock.calls[0]![0]).toEqual(MODEL_VECTOR)
    })
  })
})
