import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { ragService } from '@/ai/rag.service'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findByIds: vi.fn(),
    findAll: vi.fn(),
  },
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findById: vi.fn(),
    findByIds: vi.fn(),
    findBySlug: vi.fn(),
  },
}))

describe('RAG tenant isolation and batched collection resolution', () => {
  const mockDb = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    // Ticket 5: index queries require a model embedding source.
    stubModelEmbeddingFetch()
  })
const MODEL_VECTOR_768 = Array.from({ length: 768 }, (_, i) => Number(((i % 97) / 97).toFixed(6)))

function stubModelEmbeddingFetch(): void {
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ result: { data: [MODEL_VECTOR_768] } }),
  })) as unknown as typeof fetch
}


  it('passes a tenantId metadata filter to Vectorize query', async () => {
    const mockQuery = vi.fn().mockResolvedValue({
      matches: [
        {
          id: 'content:tenant-a:e1',
          score: 0.9,
          metadata: {
            entryId: 'e1',
            collectionSlug: 'posts',
            title: 'Tenant A post',
            snippet: 's',
            tenantId: 'tenant-a',
          },
        },
      ],
    })
    const env = { CF_API_TOKEN: 'cf-token', CLOUDFLARE_ACCOUNT_ID: 'cf-account', ASSET_VECTORS: { query: mockQuery } } as unknown as Env

    // The D1 visibility re-check runs against the real repository shape:
    // the row must still exist and be published (inside its window).
    ;(entriesRepository.findByIds as any).mockResolvedValue([
      { id: 'e1', status: 'published', publishAt: null, unpublishAt: null },
    ])

    const results = await ragService.searchRag({
      db: mockDb,
      env,
      query: 'hello',
      tenantId: 'tenant-a',
    })

    expect(mockQuery).toHaveBeenCalledTimes(1)
    const options = mockQuery.mock.calls[0]?.[1]
    expect(options.filter).toEqual({ tenantId: 'tenant-a', kind: 'content' })
    expect(results).toHaveLength(1)
    expect(results[0]?.entryId).toBe('e1')
  })

  it('filters unscoped queries to the global tenant namespace', async () => {
    const mockQuery = vi.fn().mockResolvedValue({ matches: [] })
    const env = { CF_API_TOKEN: 'cf-token', CLOUDFLARE_ACCOUNT_ID: 'cf-account', ASSET_VECTORS: { query: mockQuery } } as unknown as Env

    await ragService.searchRag({ db: mockDb, env, query: 'hello' })

    expect(mockQuery.mock.calls[0]?.[1].filter).toEqual({ tenantId: 'global', kind: 'content' })
  })

  it('still discards cross-tenant matches defensively', async () => {
    const mockQuery = vi.fn().mockResolvedValue({
      matches: [
        {
          id: 'content:tenant-b:leak',
          score: 0.99,
          metadata: { entryId: 'leak', collectionSlug: 'posts', title: 'Leak', snippet: 's' },
        },
      ],
    })
    const env = { CF_API_TOKEN: 'cf-token', CLOUDFLARE_ACCOUNT_ID: 'cf-account', ASSET_VECTORS: { query: mockQuery } } as unknown as Env
    ;(entriesRepository.findAll as any).mockResolvedValue({ rows: [], total: 0 })

    const results = await ragService.searchRag({
      db: mockDb,
      env,
      query: 'hello',
      tenantId: 'tenant-a',
    })
    expect(results).toEqual([])
  })

  it('resolves collection slugs with one batched findByIds call instead of per-row findById', async () => {
    ;(entriesRepository.findAll as any).mockResolvedValue({
      rows: [
        {
          id: 'e1',
          collectionId: 'c1',
          status: 'published',
          data: { title: 'Edge computing guide', body: 'Workers D1 KV' },
        },
        {
          id: 'e2',
          collectionId: 'c2',
          status: 'published',
          data: { title: 'Baking bread', body: 'Flour water salt' },
        },
        {
          id: 'e3',
          collectionId: 'c1',
          status: 'published',
          data: { title: 'Another edge post', body: 'Latency cold starts' },
        },
      ],
      total: 3,
    })
    ;(collectionsRepository.findByIds as any).mockResolvedValue([
      { id: 'c1', slug: 'tech' },
      { id: 'c2', slug: 'food' },
    ])

    const results = await ragService.searchRag({
      db: mockDb,
      env: undefined,
      query: 'edge computing',
      tenantId: 'tenant-a',
      limit: 5,
    })

    expect(collectionsRepository.findByIds).toHaveBeenCalledTimes(1)
    expect(collectionsRepository.findByIds).toHaveBeenCalledWith(
      mockDb,
      ['c1', 'c2'],
      'tenant-a'
    )
    expect(collectionsRepository.findById).not.toHaveBeenCalled()
    expect(results.find((r) => r.entryId === 'e1')?.collectionSlug).toBe('tech')
    expect(results.find((r) => r.entryId === 'e2')?.collectionSlug).toBe('food')
    expect(results.find((r) => r.entryId === 'e3')?.collectionSlug).toBe('tech')
  })
})