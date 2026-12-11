import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Env } from '@/env'

/**
 * r10u F4 — one Vectorize index, two id namespaces.
 *
 * `indexAssetVector` mints `${tenantId}:${assetId}` while `ragService.indexPublishedEntry`
 * mints `content:${tenantId}:${entryId}`, and BOTH stamp `tenantId` metadata. A
 * tenant-scoped Vectorize filter therefore cannot separate them: an asset query
 * returns content vectors and vice versa. `searchRag` has always discarded
 * non-`content:` ids (rag.service.ts); the asset side did not, so every content hit
 * consumed a top-K slot and then died silently in
 * `assets.service.ts` (`match.id.split(':').pop()` yields an ENTRY id that
 * `assetsRepository.findByIds` cannot resolve). The more a tenant publishes, the
 * worse semantic asset search got — with no log to distinguish "the index was empty"
 * from "the index returned only the other namespace".
 */
vi.mock('@/observability/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  redactSensitiveText: (text: string) => text,
}))

import { logger } from '@/observability/logger'
import {
  indexAssetVector,
  removeAssetVectors,
  searchAssetVectorIds,
} from '../../assets/vector-search'

describe('vector-search', () => {
  const originalFetch = globalThis.fetch
  // 768-dim fake (the production dimension assert now rejects other widths).
  const FAKE_EMBEDDING: number[] = Array.from({ length: 768 }, (_, i) =>
    i === 0 ? 0.1 : i === 1 ? 0.2 : i === 2 ? 0.3 : 0
  )

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  describe('indexAssetVector', () => {
    it('returns early when ASSET_VECTORS is not configured', async () => {
      const env = {} as Env
      await expect(
        indexAssetVector(env, { id: 'a1', filename: 'images/photo.png', mimeType: 'image/png' })
      ).resolves.toBeUndefined()
    })

    it('returns early when CF credentials are missing', async () => {
      const upsertMock = vi.fn()
      const env = {
        ASSET_VECTORS: { upsert: upsertMock },
      } as unknown as Env

      await expect(
        indexAssetVector(env, { id: 'a1', filename: 'images/photo.png', mimeType: 'image/png' })
      ).resolves.toBeUndefined()
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('signals failure when the embedding endpoint answers non-ok', async () => {
      const upsertMock = vi.fn()
      const env = {
        ASSET_VECTORS: { upsert: upsertMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
      } as unknown as Response) as unknown) as typeof fetch

      // r10u: this used to `return` quietly, so `assets.service.ts`'s
      // `.catch(() => logger.warn('asset_vector_index_failed'))` never fired and
      // an upload during a CF AI outage stayed permanently invisible to semantic
      // search with no log anywhere. The rejection is the only signal the caller
      // has; the "not configured" case above still resolves silently.
      await expect(
        indexAssetVector(env, { id: 'a1', filename: 'images/photo.png', mimeType: 'image/png' })
      ).rejects.toThrow(/embedding/i)
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('handles various embedding response formats and upserts vector with metadata', async () => {
      const upsertMock = vi.fn().mockResolvedValue({})
      const env = {
        ASSET_VECTORS: { upsert: upsertMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      // Nested data embedding format
      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            data: [FAKE_EMBEDDING],
          },
        }),
      } as unknown as Response) as unknown) as typeof fetch

      await indexAssetVector(
        env,
        { id: 'a1', filename: 'nested/folder/photo.png', mimeType: 'image/png' },
        'tenant-1'
      )

      expect(upsertMock).toHaveBeenCalledTimes(1)
      const [vectors] = upsertMock.mock.calls[0] as [Array<Record<string, unknown>>]
      expect(vectors[0]!.id).toBe('tenant-1:a1')
      expect(vectors[0]!.values).toEqual(FAKE_EMBEDDING)
      expect(vectors[0]!.metadata).toEqual({
        kind: 'asset',
        assetId: 'a1',
        tenantId: 'tenant-1',
        filename: 'nested/folder/photo.png',
        basename: 'photo.png',
        folder: 'nested/folder',
        mimeType: 'image/png',
      })
    })

    it('handles top-level embedding array and single filename without folder', async () => {
      const upsertMock = vi.fn().mockResolvedValue({})
      const env = {
        ASSET_VECTORS: { upsert: upsertMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => FAKE_EMBEDDING,
      } as unknown as Response) as unknown) as typeof fetch

      await indexAssetVector(
        env,
        { id: 'a2', filename: 'single-file.jpg', mimeType: 'image/jpeg' }
      )

      expect(upsertMock).toHaveBeenCalledTimes(1)
      const [vectors] = upsertMock.mock.calls[0] as [Array<Record<string, unknown>>]
      expect(vectors[0]!.id).toBe('global:a2')
      expect(vectors[0]!.values).toEqual(FAKE_EMBEDDING)
      expect(vectors[0]!.metadata).toEqual({
        kind: 'asset',
        assetId: 'a2',
        tenantId: 'global',
        filename: 'single-file.jpg',
        basename: 'single-file.jpg',
        folder: '',
        mimeType: 'image/jpeg',
      })
    })

    it('does not upsert, and reports, when the payload yields no numeric embeddings', async () => {
      const upsertMock = vi.fn()
      const env = {
        ASSET_VECTORS: { upsert: upsertMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      // A 200 whose body carries no usable vector is the same failure class as a
      // non-ok response: the asset is not in the index and nothing was written.
      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ invalid: 'no numbers' }),
      } as unknown as Response) as unknown) as typeof fetch

      await expect(
        indexAssetVector(env, { id: 'a3', filename: 'test.pdf', mimeType: 'application/pdf' })
      ).rejects.toThrow(/embedding/i)
      expect(upsertMock).not.toHaveBeenCalled()

      // Array with non-numbers
      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: { data: ['not-numbers'] } }),
      } as unknown as Response) as unknown) as typeof fetch

      await expect(
        indexAssetVector(env, { id: 'a4', filename: 'test.pdf', mimeType: 'application/pdf' })
      ).rejects.toThrow(/embedding/i)
      expect(upsertMock).not.toHaveBeenCalled()

      // Nested array with non-numbers
      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: { data: [['not-numbers-in-matrix']] } }),
      } as unknown as Response) as unknown) as typeof fetch

      await expect(
        indexAssetVector(env, { id: 'a5', filename: 'test.pdf', mimeType: 'application/pdf' })
      ).rejects.toThrow(/embedding/i)
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('rejects when the embedding fetch itself throws', async () => {
      const upsertMock = vi.fn()
      const env = {
        ASSET_VECTORS: { upsert: upsertMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = vi
        .fn()
        .mockRejectedValue(new Error('Connection timed out')) as unknown as typeof fetch

      await expect(
        indexAssetVector(env, { id: 'a6', filename: 'photo.png', mimeType: 'image/png' })
      ).rejects.toThrow(/embedding/i)
      expect(upsertMock).not.toHaveBeenCalled()
    })
  })

  describe('removeAssetVectors', () => {
    it('returns early when ASSET_VECTORS is missing or assetIds is empty', async () => {
      const env = {} as Env
      await expect(removeAssetVectors(env, ['a1'])).resolves.toBeUndefined()

      const deleteByIdsMock = vi.fn()
      const envWithVectors = {
        ASSET_VECTORS: { deleteByIds: deleteByIdsMock },
      } as unknown as Env
      await expect(removeAssetVectors(envWithVectors, [])).resolves.toBeUndefined()
      expect(deleteByIdsMock).not.toHaveBeenCalled()
    })

    it('deletes vectors with scoped IDs', async () => {
      const deleteByIdsMock = vi.fn().mockResolvedValue({})
      const env = {
        ASSET_VECTORS: { deleteByIds: deleteByIdsMock },
      } as unknown as Env

      await removeAssetVectors(env, ['a1', 'a2'], 'tenant-xyz')
      expect(deleteByIdsMock).toHaveBeenCalledWith(['tenant-xyz:a1', 'tenant-xyz:a2'])

      await removeAssetVectors(env, ['a3'])
      expect(deleteByIdsMock).toHaveBeenCalledWith(['global:a3'])
    })
  })

  describe('searchAssetVectorIds', () => {
    it('returns empty array when ASSET_VECTORS is missing', async () => {
      const env = {} as Env
      const matches = await searchAssetVectorIds(env, { query: 'logo', topK: 5 })
      expect(matches).toEqual([])
    })

    it('returns empty array when embedding generation fails', async () => {
      const queryMock = vi.fn()
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: false,
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'logo', topK: 5 })
      expect(matches).toEqual([])
      expect(queryMock).not.toHaveBeenCalled()
    })

    it('queries index and returns matching ids and scores', async () => {
      const queryMock = vi.fn().mockResolvedValue({
        matches: [
          { id: 'tenant-1:a1', score: 0.95 },
          { id: 'tenant-1:a2', score: 0.82 },
          { id: 123 as unknown as string, score: 0.5 },
        ],
      })
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            embedding: FAKE_EMBEDDING,
          },
        }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(
        env,
        { query: 'brand logo', topK: 2 },
        'tenant-1'
      )

      expect(queryMock).toHaveBeenCalledWith(FAKE_EMBEDDING, {
        topK: 2,
        returnMetadata: false,
        filter: { tenantId: 'tenant-1', kind: 'asset' },
      })
      expect(matches).toEqual([
        { id: 'tenant-1:a1', score: 0.95 },
        { id: 'tenant-1:a2', score: 0.82 },
      ])
    })

    it('falls back to empty array if query returns undefined matches', async () => {
      const queryMock = vi.fn().mockResolvedValue({})
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: [FAKE_EMBEDDING],
        }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'query', topK: 1 })
      expect(matches).toEqual([])
      expect(queryMock).toHaveBeenCalledWith(FAKE_EMBEDDING, {
        topK: 1,
        returnMetadata: false,
        filter: { tenantId: 'global', kind: 'asset' },
      })
    })

    it('falls back to empty array when embedding network fetch rejects', async () => {
      const queryMock = vi.fn()
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = vi.fn().mockRejectedValue(new Error('Connection timed out')) as unknown as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'fail', topK: 5 })
      expect(matches).toEqual([])
      expect(queryMock).not.toHaveBeenCalled()
    })

    it('falls back to empty array when Vectorize index.query throws an error', async () => {
      const queryMock = vi.fn().mockRejectedValue(new Error('Vectorize service unavailable'))
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: { data: [FAKE_EMBEDDING] },
        }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'query', topK: 5 })
      expect(matches).toEqual([])
      expect(queryMock).toHaveBeenCalled()
    })

    it('filters out malformed or non-string match IDs', async () => {
      const queryMock = vi.fn().mockResolvedValue({
        matches: [
          { id: 'global:valid-1', score: 0.99 },
          { id: null, score: 0.5 },
          { id: undefined, score: 0.4 },
          { id: 999, score: 0.3 },
          { notAnId: 'ignored' },
        ],
      })
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: { data: [FAKE_EMBEDDING] },
        }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'query', topK: 5 })
      expect(matches).toEqual([{ id: 'global:valid-1', score: 0.99 }])
    })

    it('discards content-namespace matches so they cannot consume asset top-K slots', async () => {
      const queryMock = vi.fn().mockResolvedValue({
        matches: [
          { id: 'content:tenant-1:entry-5', score: 0.98 },
          { id: 'tenant-1:a1', score: 0.9 },
          { id: 'content:tenant-1:entry-6', score: 0.88 },
          { id: 'tenant-1:a2', score: 0.7 },
        ],
      })
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: { data: [FAKE_EMBEDDING] } }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(
        env,
        { query: 'logo', topK: 4 },
        'tenant-1'
      )

      expect(matches).toEqual([
        { id: 'tenant-1:a1', score: 0.9 },
        { id: 'tenant-1:a2', score: 0.7 },
      ])
      expect(logger.warn).toHaveBeenCalledWith(
        'asset_vector_cross_type_matches_discarded',
        expect.objectContaining({ discarded: 2, returned: 2, tenantId: 'tenant-1', topK: 4 })
      )
    })

    it('names the cross-type discard even when the whole window was content vectors', async () => {
      const queryMock = vi.fn().mockResolvedValue({
        matches: [
          { id: 'content:global:entry-1', score: 0.99 },
          { id: 'content:global:entry-2', score: 0.95 },
        ],
      })
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: { data: [FAKE_EMBEDDING] } }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'logo', topK: 2 })

      // "The index returned nothing" and "the index returned only the other
      // namespace" must not look the same to the caller or to an operator.
      expect(matches).toEqual([])
      expect(logger.warn).toHaveBeenCalledWith(
        'asset_vector_cross_type_matches_discarded',
        expect.objectContaining({ discarded: 2, returned: 0, tenantId: 'global', topK: 2 })
      )
    })

    it('stays silent when every match is an asset id', async () => {
      const queryMock = vi.fn().mockResolvedValue({
        matches: [
          { id: 'tenant-1:a1', score: 0.9 },
          { id: 'tenant-1:a2', score: 0.8 },
        ],
      })
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = (vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ result: { data: [FAKE_EMBEDDING] } }),
      } as unknown as Response) as unknown) as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'logo', topK: 2 }, 'tenant-1')

      expect(matches).toHaveLength(2)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('reports an embedding failure that degrades search to lexical', async () => {
      const queryMock = vi.fn()
      const env = {
        ASSET_VECTORS: { query: queryMock },
        CF_API_TOKEN: 'cf-token',
        CLOUDFLARE_ACCOUNT_ID: 'cf-account',
      } as unknown as Env

      globalThis.fetch = vi
        .fn()
        .mockRejectedValue(new Error('AI unavailable')) as unknown as typeof fetch

      const matches = await searchAssetVectorIds(env, { query: 'logo', topK: 5 }, 'tenant-1')

      // Search must keep its documented [] contract (the caller falls back to
      // lexical), but the reason must be visible.
      expect(matches).toEqual([])
      expect(queryMock).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledWith(
        'asset_vector_search_embedding_unavailable',
        expect.objectContaining({ tenantId: 'tenant-1' })
      )
    })

    it('does not report an embedding failure when AI is simply not configured', async () => {
      const queryMock = vi.fn()
      const env = { ASSET_VECTORS: { query: queryMock } } as unknown as Env

      const matches = await searchAssetVectorIds(env, { query: 'logo', topK: 5 }, 'tenant-1')

      expect(matches).toEqual([])
      expect(logger.warn).not.toHaveBeenCalled()
    })
  })
})
