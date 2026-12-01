import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import type { AssetRow } from './assets.repository'

const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5'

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

function toNumberArray(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null

  if (value.every((entry) => typeof entry === 'number')) {
    return value as number[]
  }

  if (
    value.length > 0 &&
    Array.isArray(value[0]) &&
    (value[0] as unknown[]).every((v) => typeof v === 'number')
  ) {
    return value[0] as number[]
  }

  return null
}

function extractEmbedding(payload: unknown): number[] | null {
  const candidates: unknown[] = []

  if (payload && typeof payload === 'object') {
    const top = payload as Record<string, unknown>
    candidates.push(top.result)
    if (top.result && typeof top.result === 'object') {
      const nested = top.result as Record<string, unknown>
      candidates.push(nested.data)
      candidates.push(nested.embedding)
      candidates.push(nested[0])
    }
    candidates.push(top.data)
  }

  candidates.push(payload)

  for (const candidate of candidates) {
    const vector = toNumberArray(candidate)
    if (vector && vector.length > 0) {
      return vector
    }
  }

  return null
}

/**
 * Embedding outcome, told apart by provenance rather than collapsed to `null`.
 *
 * `createEmbedding` used to return `null` for BOTH "this deployment has no AI
 * credentials" (a normal configuration) and "credentials exist and the call
 * failed" (a transient outage). `indexAssetVector` could not distinguish them, so
 * it returned normally on the outage: `assets.service.ts`'s
 * `.catch(() => logger.warn('asset_vector_index_failed'))` never ran, and an
 * upload during a Cloudflare AI outage stayed permanently invisible to semantic
 * search with no log anywhere — no reconciliation sweep exists to reclaim it.
 */
type EmbeddingOutcome =
  | { status: 'ok'; vector: number[] }
  | { status: 'unconfigured' }
  | { status: 'failed' }

async function createEmbedding(workerEnv: Env, input: string): Promise<EmbeddingOutcome> {
  if (!workerEnv.CF_API_TOKEN || !workerEnv.CLOUDFLARE_ACCOUNT_ID) {
    return { status: 'unconfigured' }
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${workerEnv.CLOUDFLARE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workerEnv.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: [input] }),
      }
    )

    if (!response.ok) {
      return { status: 'failed' }
    }

    const vector = extractEmbedding((await response.json()) as unknown)
    return vector ? { status: 'ok', vector } : { status: 'failed' }
  } catch {
    return { status: 'failed' }
  }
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
      filter: { tenantId: tenantId ?? 'global' },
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
  } catch {
    return []
  }
}
