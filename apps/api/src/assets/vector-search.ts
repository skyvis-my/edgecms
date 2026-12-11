import { logger } from '@/observability/logger'
import { isTenantAiEnabled } from '@/ai/ai-access'
import type { Env } from '@/env'
import type { AssetRow } from './assets.repository'

const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5'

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

const ASSET_EMBEDDING_TIMEOUT_MS = 5000
const ASSET_EMBEDDING_MAX_INPUT_CHARS = 512

async function createEmbedding(workerEnv: Env, input: string): Promise<number[] | null> {
  if (!workerEnv.CF_API_TOKEN || !workerEnv.CLOUDFLARE_ACCOUNT_ID) {
    return null
  }

  // Slice before spend: the search query is caller-supplied and unbounded at
  // this layer. One retry on transient failure (throw/timeout, 429, 5xx)
  // mirrors ai/rag.service.ts getEmbedding.
  const text = input.slice(0, ASSET_EMBEDDING_MAX_INPUT_CHARS)
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ASSET_EMBEDDING_TIMEOUT_MS)
    try {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${workerEnv.CLOUDFLARE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerEnv.CF_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: [text] }),
          signal: controller.signal,
        }
      )

      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500
        if (retryable && attempt === 0) continue
        return null
      }

      const payload = (await response.json()) as unknown
      return extractEmbedding(payload)
    } catch {
      if (attempt === 0) continue
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  return null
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
  if (!(await isTenantAiEnabled({ workerEnv, tenantId }))) {
    return
  }

  const text = buildSearchText(asset)
  const embedding = await createEmbedding(workerEnv, text)
  if (!embedding) {
    return
  }

  const { folder, basename } = splitAssetFilename(asset.filename)

  const index = workerEnv.ASSET_VECTORS as unknown as {
    upsert: (vectors: Record<string, unknown>[]) => Promise<unknown>
  }

  await index.upsert([
    {
      id: buildVectorId(asset.id, tenantId),
      values: embedding,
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
  if (!(await isTenantAiEnabled({ workerEnv, tenantId }))) {
    return []
  }

  const embedding = await createEmbedding(workerEnv, input.query)
  if (!embedding) {
    return []
  }

  const index = workerEnv.ASSET_VECTORS as unknown as {
    query: (
      vector: number[],
      options: { topK: number; returnMetadata: boolean; filter?: Record<string, unknown> }
    ) => Promise<{ matches?: Array<{ id: string; score?: number }> }>
  }

  try {
    const result = await index.query(embedding, {
      topK: input.topK,
      returnMetadata: false,
      filter: { tenantId: tenantId ?? 'global', kind: 'asset' },
    })

    return (result?.matches ?? []).filter((match) => typeof match?.id === 'string')
  } catch (err) {
    logger.warn('asset_vector_search_query_failed', {
      tenantId: tenantId ?? 'global',
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}
