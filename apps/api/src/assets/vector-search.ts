import type { Env } from '@/env'
import {
  EMBEDDING_MODEL,
  extractEmbedding, EMBEDDING_DIMENSION,
  fetchModelEmbedding,
  isEmbeddingConfigured,
  type EmbeddingOutcome,
} from '@/ai/embedding'
import { logger } from '@/observability/logger'
import type { AssetRow } from './assets.repository'

/**
 * Namespace discriminator for the ONE Vectorize index both writers share.
 *
 * `indexAssetVector` mints `${tenantId}:${assetId}` while
 * `ai/rag.service.ts#indexPublishedEntry` mints `content:${tenantId}:${entryId}`,
 * and both stamp `tenantId` metadata — so a tenant filter cannot separate the two
 * kinds. `searchRag` has always discarded non-`content:` ids; the asset side must
 * discard `content:` ids or every content hit consumes an asset top-K slot and then
 * dies in `assets.service.ts`, where `match.id.split(':').pop()` yields an ENTRY id
 * that `assetsRepository.findByIds` cannot resolve. Asset ids are UUIDs and the only
 * literal tenant scope is 'global', so this prefix is unambiguous.
 */
const CONTENT_VECTOR_ID_PREFIX = 'content:'

type VectorMatch = {
  id: string
  score?: number
}

function splitAssetFilename(filename: string): { folder: string; basename: string } {
  const normalized = filename.replace(/\\/g, '/').trim()
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length <= 1) {
    return { folder: '', basename: segments[0] ?? normalized }
  }

  return {
    folder: segments.slice(0, -1).join('/'),
    basename: segments[segments.length - 1] ?? normalized,
  }
}

function buildVectorId(assetId: string, tenantId?: string): string {
  return `${tenantId ?? 'global'}:${assetId}`
}

const ASSET_EMBEDDING_MAX_INPUT_CHARS = 512

async function createEmbedding(workerEnv: Env, input: string): Promise<EmbeddingOutcome> {
  if (!isEmbeddingConfigured(workerEnv)) {
    return { status: 'unconfigured' }
  }
  // Slice before spend inside fetchModelEmbedding (512-char cap here, vs
  // RAG's 2048): the search query is caller-supplied and the model
  // truncates internally anyway.
  return fetchModelEmbedding(workerEnv, input, {
    maxInputChars: ASSET_EMBEDDING_MAX_INPUT_CHARS,
    extract: extractEmbedding,
    // Dimension assert (W5-06 P3): a wrong-dim model response must fail as
    // an embedding outcome here, not later as a Vectorize upsert/query error.
    expectedDimension: EMBEDDING_DIMENSION,
  })
}

function buildSearchText(asset: Pick<AssetRow, 'filename' | 'mimeType'>): string {
  const { folder, basename } = splitAssetFilename(asset.filename)
  return [basename, folder, asset.filename, asset.mimeType].filter(Boolean).join(' | ')
}

export async function indexAssetVector(
  workerEnv: Env,
  asset: Pick<AssetRow, 'id' | 'filename' | 'mimeType'>,
  tenantId?: string
): Promise<void> {
  if (!workerEnv.ASSET_VECTORS) {
    return
  }

  const text = buildSearchText(asset)
  const embedding = await createEmbedding(workerEnv, text)
  if (embedding.status === 'unconfigured') {
    // Normal dev/test configuration: nothing to index, nothing to report.
    return
  }
  if (embedding.status === 'failed') {
    // Throw, do not return: both call sites in assets.service.ts (upload,
    // updateFilename) attach `.catch(() => logger.warn('asset_vector_index*'))`,
    // so a rejection is the only thing that reaches an operator. Returning here
    // made an outage look like a successful index write.
    throw new Error(
      `asset_vector_embedding_unavailable: ${EMBEDDING_MODEL} returned no embedding for asset ${asset.id}`
    )
  }

  const { folder, basename } = splitAssetFilename(asset.filename)

  const index = workerEnv.ASSET_VECTORS as unknown as {
    upsert: (vectors: Record<string, unknown>[]) => Promise<unknown>
  }

  await index.upsert([
    {
      id: buildVectorId(asset.id, tenantId),
      values: embedding.vector,
      metadata: {
        // Kind stamp (see rag.service.ts): keeps content vectors — which
        // share the tenantId stamp — out of asset topK at the index layer.
        kind: 'asset',
        assetId: asset.id,
        tenantId: tenantId ?? 'global',
        filename: asset.filename,
        basename,
        folder,
        mimeType: asset.mimeType,
      },
    },
  ])
}

export async function removeAssetVectors(
  workerEnv: Env,
  assetIds: string[],
  tenantId?: string
): Promise<void> {
  if (!workerEnv.ASSET_VECTORS || assetIds.length === 0) {
    return
  }

  const index = workerEnv.ASSET_VECTORS as unknown as {
    deleteByIds: (ids: string[]) => Promise<unknown>
  }

  await index.deleteByIds(assetIds.map((id) => buildVectorId(id, tenantId)))
}

export async function searchAssetVectorIds(
  workerEnv: Env,
  input: { query: string; topK: number },
  tenantId?: string
): Promise<VectorMatch[]> {
  if (!workerEnv.ASSET_VECTORS) {
    return []
  }

  const embedding = await createEmbedding(workerEnv, input.query)
  if (embedding.status === 'failed') {
    // Degrade to lexical exactly as before — but say why, so "the index returned
    // nothing" is not indistinguishable from "the embedding call was down".
    logger.warn('asset_vector_search_embedding_unavailable', {
      tenantId: tenantId ?? 'global',
    })
    return []
  }
  if (embedding.status === 'unconfigured') {
    return []
  }

  const index = workerEnv.ASSET_VECTORS as unknown as {
    query: (
      vector: number[],
      options: { topK: number; returnMetadata: boolean; filter?: Record<string, unknown> }
    ) => Promise<{ matches?: Array<{ id: string; score?: number }> }>
  }

  try {
    const result = await index.query(embedding.vector, {
      topK: input.topK,
      returnMetadata: false,
      filter: { tenantId: tenantId ?? 'global', kind: 'asset' },
    })

    const matches = (result?.matches ?? []).filter((match) => typeof match?.id === 'string')
    // r10u-F4: `filter: { tenantId }` cannot exclude the content namespace, because
    // rag.service.ts stamps the same tenantId on `content:<tenant>:<entry>`. Without
    // this discard the caller's `match.id.split(':').pop()` hands ENTRY ids to
    // `assetsRepository.findByIds`, so top-K slots vanish unresolvably and semantic
    // asset ranking degrades in proportion to how much the tenant publishes — in
    // silence. The caller-side half of this defect (the split(':').pop() itself, and
    // requesting enough candidates to survive the discard) lives in assets.service.ts
    // and is deferred to a later lane.
    const assetMatches = matches.filter(
      (match) => !match.id.startsWith(CONTENT_VECTOR_ID_PREFIX)
    )
    const discarded = matches.length - assetMatches.length
    if (discarded > 0) {
      logger.warn('asset_vector_cross_type_matches_discarded', {
        discarded,
        returned: assetMatches.length,
        tenantId: tenantId ?? 'global',
        topK: input.topK,
      })
    }
    return assetMatches
  } catch (err) {
    // The caller also logs its lexical fallback; this records that the
    // INDEX query itself failed (vs. the embedding call above), so the two
    // failure stages stay distinguishable in logs.
    logger.warn('asset_vector_search_query_failed', {
      tenantId: tenantId ?? 'global',
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}
