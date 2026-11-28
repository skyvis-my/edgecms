import type { Database } from '@/database/db'
import { isTenantAiEnabled } from './ai-access'
import type { Env } from '@/env'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { logger } from '@/observability/logger'

const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5'
const EMBEDDING_DIMENSION = 768

type RagSearchResult = {
  entryId: string
  collectionSlug: string
  title: string
  snippet: string
  score: number
}

/**
 * Recursively extracts plain text from entry data values, including
 * TipTap / ProseMirror JSON AST and nested fields.
 */
export function extractTextFromContent(value: unknown): string {
  if (!value) return ''
  if (typeof value === 'string') {
    // Strip simple HTML tags if string contains HTML
    return value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) {
    return value.map(extractTextFromContent).filter(Boolean).join(' ')
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    // TipTap / ProseMirror node
    if (obj.text && typeof obj.text === 'string') {
      return obj.text
    }
    if (Array.isArray(obj.content)) {
      return obj.content.map(extractTextFromContent).filter(Boolean).join(' ')
    }
    return Object.values(obj).map(extractTextFromContent).filter(Boolean).join(' ')
  }
  return ''
}

/**
 * Builds a deterministic mock embedding for tests / environments without Workers AI.
 */
function createDeterministicEmbedding(text: string): number[] {
  const vector = Array.from({ length: EMBEDDING_DIMENSION }, () => 0)
  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i)
    const idx = (charCode * 31 + i) % EMBEDDING_DIMENSION
    vector[idx] = ((vector[idx] ?? 0) + (charCode / 255)) % 1
  }
  // Normalize vector
  const magnitude = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0)) || 1
  return vector.map((val) => Number((val / magnitude).toFixed(6)))
}

/**
 * Computes cosine similarity between two numeric vectors.
 */
function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dotProduct = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const valA = a[i] ?? 0
    const valB = b[i] ?? 0
    dotProduct += valA * valB
    normA += valA * valA
    normB += valB * valB
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dotProduct / denom
}

type AiBindingRun = { run: (model: string, args: unknown) => Promise<unknown> }

/** Attempts an embedding through the native Cloudflare Workers AI hypervisor binding. */
async function embeddingFromAiBinding(aiBinding: AiBindingRun, text: string): Promise<number[] | null> {
  try {
    const res = (await aiBinding.run(EMBEDDING_MODEL, {
      text: [text.slice(0, 2048)],
    })) as { data?: number[][] }
    const vec = res?.data?.[0]
    if (Array.isArray(vec) && vec.length > 0) {
      return vec
    }
  } catch {
    // Fall through to outbound fetch or deterministic fallback
  }
  return null
}

/** Attempts an embedding through the outbound Cloudflare AI REST API. */
async function embeddingFromCloudflareApi(
  env: Env,
  accountId: string,
  apiToken: string,
  text: string
): Promise<number[] | null> {
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: [text.slice(0, 2048)] }),
      }
    )
    if (response.ok) {
      const payload = (await response.json()) as { result?: { data?: number[][] } }
      const vec = payload?.result?.data?.[0]
      if (Array.isArray(vec) && vec.length > 0) {
        return vec
      }
    }
  } catch {
    // Fall through to deterministic fallback
  }
  return null
}

/**
 * Computes embedding for text using native Cloudflare Workers AI hypervisor binding,
 * outbound Cloudflare AI API, or deterministic fallback.
 */
export async function getEmbedding(env: Env | undefined, text: string): Promise<number[]> {
  // 1. Native Cloudflare Workers AI hypervisor binding (12ms-20ms edge SLA)
  const aiBinding = (env as unknown as { AI?: AiBindingRun })?.AI
  if (aiBinding && typeof aiBinding.run === 'function') {
    const vec = await embeddingFromAiBinding(aiBinding, text)
    if (vec) return vec
  }

  // 2. Outbound Cloudflare API fetch
  if (env?.CF_API_TOKEN && env?.CLOUDFLARE_ACCOUNT_ID) {
    const vec = await embeddingFromCloudflareApi(env, env.CLOUDFLARE_ACCOUNT_ID, env.CF_API_TOKEN, text)
    if (vec) return vec
  }

  return createDeterministicEmbedding(text)
}

/**
 * Reciprocal Rank Fusion (RRF)
 * Combines BM25 lexical rank with Vector semantic rank:
 * RRF(d) = (w1 / (k + rank_lexical(d))) + (w2 / (k + rank_vector(d)))
 */
export function computeReciprocalRankFusion<T extends { entryId: string }>(
  lexicalResults: T[],
  vectorResults: T[],
  k = 60,
  weightLexical = 0.5,
  weightVector = 0.5
): Array<T & { rrfScore: number }> {
  const scoreMap = new Map<string, { item: T; score: number }>()

  lexicalResults.forEach((item, index) => {
    const rank = index + 1
    const rrf = weightLexical / (k + rank)
    scoreMap.set(item.entryId, { item, score: rrf })
  })

  vectorResults.forEach((item, index) => {
    const rank = index + 1
    const rrf = weightVector / (k + rank)
    const existing = scoreMap.get(item.entryId)
    if (existing) {
      existing.score += rrf
    } else {
      scoreMap.set(item.entryId, { item, score: rrf })
    }
  })

  return Array.from(scoreMap.values())
    .map(({ item, score }) => ({ ...item, rrfScore: Number(score.toFixed(6)) }))
    .sort((a, b) => b.rrfScore - a.rrfScore)
}

/**
 * Vectorize semantic search. Returns null when the binding is unavailable,
 * yields no matches, or fails, so the caller falls back to database ranking.
 */
async function searchVectorizeIndex(params: {
  env: Env | undefined
  queryVector: number[]
  tenantId?: string
  collectionSlug?: string
  limit: number
}): Promise<RagSearchResult[] | null> {
  const { env, queryVector, tenantId, collectionSlug, limit } = params

  const vectorize = env?.ASSET_VECTORS as unknown as {
    query?: (
      vector: number[],
      options?: { topK?: number; filter?: Record<string, unknown>; returnMetadata?: boolean }
    ) => Promise<{ matches?: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> }>
  } | undefined
  if (!vectorize || typeof vectorize.query !== 'function') return null

  try {
    const queryRes = await vectorize.query(queryVector, {
      topK: limit,
      returnMetadata: true,
    })

    const matches = (queryRes.matches ?? [])
      .filter((m) => m.id.startsWith(`content:${tenantId ?? 'global'}:`))
      .map((m) => {
        const meta = (m.metadata ?? {}) as Record<string, string>
        return {
          entryId: meta.entryId ?? m.id.split(':').pop() ?? '',
          collectionSlug: meta.collectionSlug ?? '',
          title: meta.title ?? '',
          snippet: meta.snippet ?? '',
          score: Number((m.score ?? 0).toFixed(4)),
        }
      })

    if (matches.length === 0) return null
    if (collectionSlug) {
      return matches.filter((m) => m.collectionSlug === collectionSlug).slice(0, limit)
    }
    return matches.slice(0, limit)
  } catch (err) {
    logger.warn('vectorize_query_failed_falling_back', {
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/** Resolves an entry's collection slug via cache, repository lookup, or collection-id fallback. */
async function resolveEntryCollectionSlug(
  db: Database,
  entry: { collectionId: string },
  tenantId: string | undefined,
  slugMap: Map<string, string>
): Promise<string> {
  const cached = slugMap.get(entry.collectionId)
  if (cached) return cached

  let slug: string | undefined
  try {
    if (typeof collectionsRepository?.findById === 'function') {
      const col = await collectionsRepository.findById(db, entry.collectionId, tenantId)
      slug = col?.slug
    }
  } catch {
    // Ignore collection lookup failure
  }
  slug = slug || entry.collectionId || ''
  if (slug) slugMap.set(entry.collectionId, slug)
  return slug
}

/**
 * Resolves the collection id to filter fallback ranking by.
 * Returns null when the slug matches no collection, undefined when no filter applies.
 */
async function resolveFilterCollectionId(
  db: Database,
  collectionSlug: string | undefined,
  tenantId: string | undefined
): Promise<string | null | undefined> {
  if (!collectionSlug) return undefined
  try {
    if (typeof collectionsRepository?.findBySlug === 'function') {
      const targetCol = await collectionsRepository.findBySlug(db, collectionSlug, tenantId)
      if (!targetCol) return null
      return targetCol.id
    }
  } catch {
    // Fall through
  }
  return undefined
}

/**
 * Resilient fallback: Query published entries from database and rank by embedding similarity.
 */
async function searchDatabaseFallback(params: {
  db: Database
  queryVector: number[]
  tenantId?: string
  collectionSlug?: string
  limit: number
}): Promise<RagSearchResult[]> {
  const { db, tenantId, collectionSlug, limit, queryVector } = params
  try {
    const filterCollectionId = await resolveFilterCollectionId(db, collectionSlug, tenantId)
    if (filterCollectionId === null) return []

    const entriesResult = await entriesRepository.findAll(db, {
      tenantId,
      collectionId: filterCollectionId,
      status: 'published',
      perPage: Math.max(limit * 3, 20),
    })

    const rows = Array.isArray(entriesResult) ? entriesResult : (entriesResult?.rows ?? [])
    const slugMap = new Map<string, string>()
    if (collectionSlug && filterCollectionId) {
      slugMap.set(filterCollectionId, collectionSlug)
    }

    const scored: RagSearchResult[] = []
    for (const entry of rows) {
      const entryData = (entry.data ?? {}) as Record<string, unknown>
      const title = String(entryData.title || entryData.name || entry.slug || entry.id)
      const fullText = `${title} ${extractTextFromContent(entryData)}`.trim()
      if (!fullText) continue

      let entryColSlug = slugMap.get(entry.collectionId)
      if (!entryColSlug) {
        entryColSlug = await resolveEntryCollectionSlug(db, entry, tenantId, slugMap)
      }

      const entryVector = createDeterministicEmbedding(fullText)
      const score = cosineSimilarity(queryVector, entryVector)

      scored.push({
        entryId: entry.id,
        collectionSlug: entryColSlug ?? '',
        title,
        snippet: fullText.slice(0, 200),
        score: Number(score.toFixed(4)),
      })
    }

    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  } catch {
    return []
  }
}

export const ragService = {
  /**
   * Indexes a published entry's content into Vectorize for semantic retrieval.
   */
  async indexPublishedEntry(
    db: Database,
    env: Env | undefined,
    entryId: string,
    tenantId?: string
  ): Promise<boolean> {
    try {
      // HS-14: published content is not embedded for tenants with AI turned off.
      if (!(await isTenantAiEnabled({ db, workerEnv: env, tenantId }))) {
        return false
      }
      const entry = await entriesRepository.findById(db, entryId, tenantId)
      if (!entry || entry.status !== 'published') {
        return false
      }

      const collection = await collectionsRepository.findById(db, entry.collectionId, tenantId)
      const collectionSlug = collection?.slug ?? entry.collectionId

      const entryData = (entry.data ?? {}) as Record<string, unknown>
      const title = String(entryData.title || entryData.name || entry.slug || entry.id)
      const fullText = `${title} ${extractTextFromContent(entryData)}`.trim()

      if (!fullText) return false

      const vector = await getEmbedding(env, fullText)
      const vectorId = `content:${tenantId ?? 'global'}:${entryId}`

      // If Vectorize binding is available, upsert vector with metadata
      const vectorize = env?.ASSET_VECTORS as unknown as {
        upsert?: (vectors: Array<{ id: string; values: number[]; metadata?: Record<string, unknown> }>) => Promise<unknown>
      } | undefined

      if (vectorize && typeof vectorize.upsert === 'function') {
        await vectorize.upsert([
          {
            id: vectorId,
            values: vector,
            metadata: {
              entryId,
              collectionSlug,
              title: title.slice(0, 100),
              snippet: fullText.slice(0, 300),
              tenantId: tenantId ?? 'global',
            },
          },
        ])
      }

      return true
    } catch (err) {
      logger.warn('rag_indexing_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  /**
   * Removes an unpublished or deleted entry from Vectorize index.
   */
  async removePublishedEntry(
    env: Env | undefined,
    entryId: string,
    tenantId?: string
  ): Promise<boolean> {
    const vectorId = `content:${tenantId ?? 'global'}:${entryId}`
    const vectorize = env?.ASSET_VECTORS as unknown as {
      deleteByIds?: (ids: string[]) => Promise<unknown>
    } | undefined

    if (vectorize && typeof vectorize.deleteByIds === 'function') {
      try {
        await vectorize.deleteByIds([vectorId])
        return true
      } catch (err) {
        logger.warn('vectorize_delete_failed', {
          vectorId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return false
  },

  /**
   * Searches content semantically across published entries using natural language queries.
   */
  async searchRag(params: {
    db: Database
    env: Env | undefined
    query: string
    tenantId?: string
    collectionSlug?: string
    limit?: number
  }): Promise<RagSearchResult[]> {
    const { db, env, query, tenantId, collectionSlug, limit = 5 } = params
    const cleanQuery = query.trim()
    if (!cleanQuery) return []
    if (!(await isTenantAiEnabled({ db, workerEnv: env, tenantId }))) return []

    const queryVector = await getEmbedding(env, cleanQuery)

    // 1. If Vectorize binding is available, perform vector similarity search
    const vectorResults = await searchVectorizeIndex({
      env,
      queryVector,
      tenantId,
      collectionSlug,
      limit,
    })
    if (vectorResults) return vectorResults

    // 2. Resilient fallback: rank published entries from the database by embedding similarity
    return searchDatabaseFallback({ db, queryVector, tenantId, collectionSlug, limit })
  },
}
