import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import {
  extractTextFromContent,
  getEmbedding,
  ragService,
  sweepRagReindex,
} from '@/ai/rag.service'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findByIds: vi.fn(),
    findRagCandidates: vi.fn().mockResolvedValue({ rows: [] }),
    findRecentlyPublished: vi.fn().mockResolvedValue([]),
  },
}))

const MODEL_VECTOR_768 = Array.from({ length: 768 }, (_, i) => Number(((i % 97) / 97).toFixed(6)))

function stubModelEmbeddingFetch(): void {
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ result: { data: [MODEL_VECTOR_768] } }),
  })) as unknown as typeof fetch
}

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findById: vi.fn(),
    findBySlug: vi.fn(),
  },
}))

describe('Vectorize Content RAG Pipeline (C-18)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('extractTextFromContent', () => {
    it('extracts plain string and strips HTML tags', () => {
      const text = extractTextFromContent('<p>Hello <strong>World</strong>!</p>')
      expect(text).toBe('Hello World !')
    })

    it('extracts primitives and arrays', () => {
      expect(extractTextFromContent(42)).toBe('42')
      expect(extractTextFromContent(true)).toBe('true')
      expect(extractTextFromContent(['apple', 'banana'])).toBe('apple banana')
    })

    it('recursively parses TipTap / ProseMirror AST document structures', () => {
      const doc = {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'First paragraph with ' },
              { type: 'text', text: 'bold content.' },
            ],
          },
          {
            type: 'heading',
            attrs: { level: 2 },
            content: [{ type: 'text', text: 'Section Title' }],
          },
        ],
      }
      const extracted = extractTextFromContent(doc)
      expect(extracted).toContain('First paragraph with')
      expect(extracted).toContain('bold content.')
      expect(extracted).toContain('Section Title')
    })

    it('bounds the walk by maxChars without changing under-cap output', () => {
      const doc = {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'alpha beta ' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'gamma delta epsilon zeta' }] },
        ],
      }
      expect(extractTextFromContent(doc)).toBe('alpha beta  gamma delta epsilon zeta')
      // Budget stops traversal: later siblings contribute nothing once spent.
      expect(extractTextFromContent(doc, 10)).toBe('alpha beta')
      expect(extractTextFromContent(['one', 'two', 'three'], 3)).toBe('one')
      expect(extractTextFromContent('1234567890', 4)).toBe('1234')
    })

    it('bounds deeply nested payloads instead of overflowing the stack (ticket 42)', () => {
      let deep: unknown = 'leaf'
      for (let i = 0; i < 50000; i++) deep = { content: [deep] }
      expect(() => extractTextFromContent(deep, 2048)).not.toThrow()
      // Depth cap stops the walk long before the leaf; partial text, no throw.
      expect(extractTextFromContent(deep, 2048)).toBe('')

      const wide = Array.from({ length: 20000 }, () => ({}))
      expect(() => extractTextFromContent(wide, 2048)).not.toThrow()
      expect(extractTextFromContent(wide, 2048)).toBe('')
    })

    it('handles empty or nullish values safely', () => {
      expect(extractTextFromContent(null)).toBe('')
      expect(extractTextFromContent(undefined)).toBe('')
      expect(extractTextFromContent({})).toBe('')
    })
  })

  describe('getEmbedding', () => {
    it('produces deterministic 768-dimensional normalized embeddings for fallback', async () => {
      const vector = await getEmbedding(undefined, 'EdgeCMS Cloudflare Workers')
      // r10u F3: `getEmbedding` now returns `number[] | null`, and `null` is
      // reserved for "credentials configured but the model did not answer". An
      // UNCONFIGURED env must still yield the deterministic stand-in — this is the
      // documented dev/test mode, so it is pinned explicitly rather than assumed.
      expect(vector).not.toBeNull()
      expect(vector!).toHaveLength(768)
      // Magnitude check
      const magnitude = Math.sqrt(vector!.reduce((sum, v) => sum + v * v, 0))
      expect(magnitude).toBeGreaterThan(0.99)
      expect(magnitude).toBeLessThan(1.01)

      // Deterministic identical text produces identical embedding
      const vector2 = await getEmbedding(undefined, 'EdgeCMS Cloudflare Workers')
      expect(vector).toEqual(vector2)
    })
  })

  describe('indexPublishedEntry', () => {
    const mockDb = {} as Database

    it('skips non-existent or draft entries', async () => {
      ;(entriesRepository.findById as any).mockResolvedValueOnce(null)
      const env = { ASSET_VECTORS: { upsert: vi.fn() } } as unknown as Env
      const res1 = await ragService.indexPublishedEntry(mockDb, env, 'entry-none')
      expect(res1).toBe(false)

      ;(entriesRepository.findById as any).mockResolvedValueOnce({
        id: 'entry-draft',
        status: 'draft',
      })
      const res2 = await ragService.indexPublishedEntry(mockDb, env, 'entry-draft')
      expect(res2).toBe(false)
    })

    it('indexes published entry into Vectorize binding when provided', async () => {
      ;(entriesRepository.findById as any).mockResolvedValue({
        id: 'entry-published',
        collectionId: 'articles',
        status: 'published',
        data: {
          title: 'Building Edge CMS',
          body: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Deep dive into D1 and KV' }] }],
          },
        },
      })
      ;(collectionsRepository.findById as any).mockResolvedValue({
        id: 'articles',
        slug: 'articles',
      })

      const mockUpsert = vi.fn().mockResolvedValue({})
      // Ticket 5: index writes require a model embedding source; an
      // unconfigured env's deterministic stand-in is refused (see r10u).
      stubModelEmbeddingFetch()
      const mockEnv = {
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
        ASSET_VECTORS: {
          upsert: mockUpsert,
        },
      } as unknown as Env

      const indexed = await ragService.indexPublishedEntry(mockDb, mockEnv, 'entry-published', 'tenant-1')
      expect(indexed).toBe(true)
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      const upsertArgs = mockUpsert.mock.calls[0]![0]
      expect(upsertArgs[0]!.id).toBe('content:tenant-1:entry-published')
      expect(upsertArgs[0]!.metadata.title).toBe('Building Edge CMS')
      expect(upsertArgs[0]!.metadata.collectionSlug).toBe('articles')
      const repeated = {
        ...mockEnv,
        ASSET_VECTORS: { upsert: mockUpsert, getByIds: vi.fn(async () => upsertArgs) },
      } as unknown as Env
      expect(await ragService.indexPublishedEntry(mockDb, repeated, 'entry-published', 'tenant-1')).toBe(true)
      expect(mockUpsert).toHaveBeenCalledTimes(1)
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    })

    it('retries transient upsert failures before giving up', async () => {
      ;(entriesRepository.findById as any).mockResolvedValue({
        id: 'entry-retry',
        collectionId: 'articles',
        status: 'published',
        data: { title: 'Retry me' },
      })
      ;(collectionsRepository.findById as any).mockResolvedValue({ id: 'articles', slug: 'articles' })
      stubModelEmbeddingFetch()
      const mockUpsert = vi
        .fn()
        .mockRejectedValueOnce(new Error('vectorize 503'))
        .mockRejectedValueOnce(new Error('vectorize 503'))
        .mockResolvedValue({})
      const env = {
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
        ASSET_VECTORS: { upsert: mockUpsert, getByIds: vi.fn(async () => []) },
      } as unknown as Env
      expect(await ragService.indexPublishedEntry(mockDb, env, 'entry-retry', 'tenant-1')).toBe(true)
      expect(mockUpsert).toHaveBeenCalledTimes(3)
    })
  })

  describe('sweepRagReindex', () => {
    it('reindexes recently published entries across tenants', async () => {
      ;(entriesRepository.findRecentlyPublished as any).mockResolvedValue([
        { id: 'e1', tenantId: 'tenant-a' },
        { id: 'e2', tenantId: 'tenant-b' },
      ])
      ;(entriesRepository.findById as any).mockResolvedValue({
        id: 'e1',
        collectionId: 'articles',
        status: 'published',
        data: { title: 'T' },
      })
      ;(collectionsRepository.findById as any).mockResolvedValue({ id: 'articles', slug: 'articles' })
      stubModelEmbeddingFetch()
      const upsert = vi.fn().mockResolvedValue({})
      const env = {
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
        ASSET_VECTORS: { upsert, getByIds: vi.fn(async () => []) },
      } as unknown as Env
      const res = await sweepRagReindex({} as Database, env)
      expect(res).toEqual({ attempted: 2, indexed: 2 })
      expect(upsert).toHaveBeenCalledTimes(2)
    })
  })

  describe('searchRag', () => {
    const mockDb = {} as Database

    it('returns empty array on empty query', async () => {
      const results = await ragService.searchRag({
        db: mockDb,
        env: undefined,
        query: '   ',
      })
      expect(results).toEqual([])
    })

    it('queries Vectorize binding directly when configured', async () => {
      const mockQuery = vi.fn().mockResolvedValue({
        matches: [
          {
            id: 'content:tenant-1:post-1',
            score: 0.9542,
            metadata: {
              entryId: 'post-1',
              collectionSlug: 'posts',
              title: 'Vectorize Search',
              snippet: 'Semantic retrieval on Cloudflare Workers',
            },
          },
        ],
      })

      stubModelEmbeddingFetch()
      const mockEnv = {
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
        ASSET_VECTORS: {
          query: mockQuery,
        },
      } as unknown as Env

      // Visibility re-check: the matched row is still published in D1.
      ;(entriesRepository.findByIds as any).mockResolvedValue([
        { id: 'post-1', status: 'published', publishAt: null, unpublishAt: null },
      ])

      const results = await ragService.searchRag({
        db: mockDb,
        env: mockEnv,
        query: 'semantic vector search',
        tenantId: 'tenant-1',
        limit: 5,
      })

      expect(results).toHaveLength(1)
      expect(results[0]?.entryId).toBe('post-1')
      expect(results[0]?.score).toBe(0.9542)
    })

    it('falls back to database cosine similarity ranking when Vectorize is absent', async () => {
      ;(entriesRepository.findRagCandidates as any).mockResolvedValue({
        rows: [
          {
            id: 'post-alpha',
            status: 'published',
            data: {
              title: 'Cloudflare Edge Performance',
              body: 'Running edge functions with sub-millisecond cold starts.',
            },
          },
          {
            id: 'post-beta',
            status: 'published',
            data: {
              title: 'Baking Sourdough Bread',
              body: 'Flour, water, salt, and wild yeast fermentation.',
            },
          },
        ],
      })

      const results = await ragService.searchRag({
        db: mockDb,
        env: undefined,
        query: 'edge performance and latency',
        limit: 2,
      })

      expect(results).toHaveLength(2)
      expect(results[0]?.score).toBeGreaterThan(0)
      expect(results[1]?.score).toBeGreaterThan(0)
      expect(results[0]?.score).toBeGreaterThanOrEqual(results[1]?.score ?? 0)
      expect(results.some((r) => r.entryId === 'post-alpha')).toBe(true)
      expect(results.some((r) => r.entryId === 'post-beta')).toBe(true)
    })

    it('never queries the index with a deterministic vector when AI is unconfigured (ticket 5)', async () => {
      const mockQuery = vi.fn().mockResolvedValue({ matches: [] })
      const mockEnv = { ASSET_VECTORS: { query: mockQuery } } as unknown as Env
      ;(entriesRepository.findRagCandidates as any).mockResolvedValue({
        rows: [
          {
            id: 'post-alpha',
            collectionId: 'articles',
            status: 'published',
            publishAt: null,
            unpublishAt: null,
            data: { title: 'Edge Performance', body: 'sub-millisecond cold starts' },
          },
        ],
      })

      const results = await ragService.searchRag({
        db: mockDb,
        env: mockEnv,
        query: 'edge performance',
        tenantId: 'tenant-1',
        limit: 3,
      })

      expect(mockQuery).not.toHaveBeenCalled()
      expect(results.map((r) => r.entryId)).toEqual(['post-alpha'])
    })

    it('database fallback excludes rows outside the publish window (ticket 5)', async () => {
      const now = Date.now()
      const iso = (ms: number) => new Date(ms).toISOString()
      ;(entriesRepository.findRagCandidates as any).mockResolvedValue({
        rows: [
          {
            id: 'post-live',
            collectionId: 'articles',
            status: 'published',
            publishAt: iso(now - 60_000),
            unpublishAt: iso(now + 60_000),
            data: { title: 'Edge Live', body: 'edge content currently public' },
          },
          {
            id: 'post-expired',
            collectionId: 'articles',
            status: 'published',
            publishAt: iso(now - 120_000),
            unpublishAt: iso(now - 60_000),
            data: { title: 'Edge Expired', body: 'edge content past unpublish' },
          },
          {
            id: 'post-future',
            collectionId: 'articles',
            status: 'published',
            publishAt: iso(now + 60_000),
            unpublishAt: null,
            data: { title: 'Edge Future', body: 'edge content not yet public' },
          },
          {
            id: 'post-garbage-window',
            collectionId: 'articles',
            status: 'published',
            publishAt: 'not-a-date',
            unpublishAt: null,
            data: { title: 'Edge Garbage', body: 'edge content malformed window' },
          },
        ],
      })

      const results = await ragService.searchRag({
        db: mockDb,
        env: undefined,
        query: 'edge content',
        tenantId: 'tenant-1',
        limit: 10,
      })

      expect(results.map((r) => r.entryId)).toEqual(['post-live'])
    })

    it('filters database search by collectionSlug and resolves collectionSlug on results', async () => {
      ;(entriesRepository.findRagCandidates as any).mockResolvedValue({
        rows: [
          {
            id: 'post-1',
            collectionSlug: 'tech',
            status: 'published',
            data: { title: 'Edge Cloud', body: 'Edge computing is fast.' },
          },
        ],
      })

      const results = await ragService.searchRag({
        db: mockDb,
        env: undefined,
        query: 'edge computing',
        collectionSlug: 'tech',
      })

      expect(results).toHaveLength(1)
      expect(results[0]?.collectionSlug).toBe('tech')
      expect(entriesRepository.findRagCandidates).toHaveBeenCalledWith(
        mockDb,
        { tenantId: 'global', collectionSlug: 'tech' }
      )
    })
  })
})
