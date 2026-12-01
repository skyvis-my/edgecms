import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { eq } from 'drizzle-orm'
import { collections, entries } from '@/database/schema'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { logger } from '@/observability/logger'

const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5'
const EMBEDDING_DIMENSION = 768

export type RagSearchResult = {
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

/**
 * Computes embedding for text using Cloudflare Workers AI or deterministic fallback.
 *
 * The return value carries its provenance: `number[]` is a vector the caller may
 * index, `null` means "credentials are configured but the model did not answer"
 * (non-ok response, transport failure, or a body with no usable vector). The
 * deterministic stand-in is returned ONLY when no credentials are configured,
 * which is the documented dev/test mode.
 *
 * That distinction is load-bearing. `createDeterministicEmbedding` is a
 * character-hash bag, but it is `EMBEDDING_DIMENSION`-shaped and normalized, so a
 * silent swap into the real index is indistinguishable from a model vector at
 * query time: one AI 429 during a publish used to overwrite a good vector and
 * report success, after which `searchRag` returned arbitrary neighbours with
 * confident 4-decimal scores. Callers that write to Vectorize must not.
 */
export async function getEmbedding(env: Env | undefined, text: string): Promise<number[] | null> {
  if (env?.CF_API_TOKEN && env?.CLOUDFLARE_ACCOUNT_ID) {
    try {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.CF_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: [text.slice(0, 2048)] }),
        }
      )
      if (!response.ok) {
        logger.warn('rag_embedding_request_failed', {
          status: response.status,
          model: EMBEDDING_MODEL,
        })
        return null
      }
      const payload = (await response.json()) as { result?: { data?: number[][] } }
      const vec = payload?.result?.data?.[0]
      if (Array.isArray(vec) && vec.length > 0) {
        return vec
      }
      logger.warn('rag_embedding_response_unusable', { model: EMBEDDING_MODEL })
      return null
    } catch (err) {
      logger.warn('rag_embedding_request_threw', {
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  }

  return createDeterministicEmbedding(text)
}

/**
 * Removes an entry's vectors from Vectorize (unpublish / delete contract).
 *
 * Mirrors the vector id minted by `indexPublishedEntry`:
 * `content:${tenantId ?? 'global'}:${entryId}`. Callers that know the tenant
 * scope should pass `tenantId` explicitly (required once the entry row is
 * already deleted). When omitted, the tenant is resolved best-effort from
 * the entry's collection row; unresolvable scopes fall back to 'global'.
 *
 * Returns true when the delete was issued to Vectorize, false when the
 * binding is unavailable or the delete failed (logged, never thrown — vector
 * cleanup must not fail the calling mutation).
 */
export async function removeEntryVectors(
  db: Database,
  env: Env | undefined,
  entryId: string,
  tenantId?: string
): Promise<boolean> {
  const vectorize = env?.ASSET_VECTORS as unknown as {
    deleteByIds?: (ids: string[]) => Promise<unknown>
  } | undefined

  if (!vectorize || typeof vectorize.deleteByIds !== 'function') {
    return false
  }

  let scope = tenantId
  if (!scope) {
    try {
      const rows = await db
        .select({ tenantId: collections.tenantId })
        .from(entries)
        .innerJoin(collections, eq(collections.id, entries.collectionId))
        .where(eq(entries.id, entryId))
        .limit(1)
      scope = rows[0]?.tenantId ?? undefined
    } catch {
      // Best-effort tenant resolution; fall back to the global scope below.
    }
  }

  const vectorId = `content:${scope ?? 'global'}:${entryId}`
  try {
    await vectorize.deleteByIds([vectorId])
    return true
  } catch (err) {
    logger.warn('rag_vector_removal_failed', {
      entryId,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * Defense in depth for `searchRag`: Vectorize is an async projection of D1 and
 * can always lag reality (a missed teardown, a direct SQL write, an in-flight
 * unpublish). Re-read the candidate ids under the caller's tenant scope and
 * keep only rows that are STILL published, so a stale vector can never serve a
 * title/snippet for content that is no longer public.
 *
 * A read that ERRORS yields "nothing is visible" (the caller then falls through
 * to the database ranking, which is authoritative by construction) rather than
 * trusting the index. The one fail-open case is a driver that does not expose
 * `findByIds` at all — same capability-probe idiom this file already uses for
 * `collectionsRepository.findByIds`, logged so a silent degradation is visible.
 */
async function retainStillPublished(
  db: Database,
  matches: RagSearchResult[],
  tenantScope: string
): Promise<RagSearchResult[]> {
  const ids = [
    ...new Set(
      matches
        .map((match) => match.entryId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ].slice(0, 100)
  if (ids.length === 0) return []

  if (typeof entriesRepository?.findByIds !== 'function') {
    logger.warn('rag_visibility_recheck_unavailable', { candidates: ids.length })
    return matches
  }

  let rows: Array<{ id: string; status: string }>
  try {
    rows = await entriesRepository.findByIds(db, ids, tenantScope)
  } catch (err) {
    logger.warn('rag_visibility_recheck_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }

  const published = new Set(
    rows.filter((row) => row.status === 'published').map((row) => row.id)
  )
  const dropped = matches.filter((match) => !published.has(match.entryId))
  if (dropped.length > 0) {
    // Means the index still carries content D1 no longer publishes: teardown
    // missed a path. Surface it instead of silently filtering forever.
    logger.warn('rag_stale_vectors_filtered', {
      entryIds: dropped.map((match) => match.entryId).join(','),
      tenantScope,
    })
  }
  return matches.filter((match) => published.has(match.entryId))
}

export const ragService = {
  /**
   * Removes an entry's vectors from Vectorize (see standalone
   * `removeEntryVectors` — the unpublish/delete contract for publishers).
   */
  removeEntryVectors,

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
      if (!vector) {
        // Configured AI that did not answer. Writing the deterministic stand-in
        // here would overwrite a good vector with a character hash and still
        // report success, so the write is skipped and the caller sees `false`.
        logger.warn('rag_index_skipped_embedding_unavailable', { entryId })
        return false
      }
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

    const queryVector = await getEmbedding(env, cleanQuery)
    // A failed embedding is never queried against the index: the index holds model
    // vectors, so a deterministic stand-in would score as noise and the confident
    // 4-decimal results would be meaningless. It IS the correct comparison basis
    // for the database ranking below (which scores against
    // `createDeterministicEmbedding`), so the request still answers — from the
    // authoritative source — instead of degrading silently.
    const rankingVector = queryVector ?? createDeterministicEmbedding(cleanQuery)
    if (!queryVector) {
      logger.warn('rag_query_embedding_unavailable_falling_back', {
        tenantScope: tenantId ?? 'global',
      })
    }

    // 1. If Vectorize binding is available, perform vector similarity search
    const vectorize = env?.ASSET_VECTORS as unknown as {
      query?: (
        vector: number[],
        options?: { topK?: number; filter?: Record<string, unknown>; returnMetadata?: boolean }
      ) => Promise<{ matches?: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> }>
    } | undefined

    if (queryVector && vectorize && typeof vectorize.query === 'function') {
      try {
        // Tenant isolation at the index layer: metadata.tenantId is written by
        // indexPublishedEntry ('global' when unscoped). Filter server-side so
        // other tenants' vectors never enter the candidate set; the id-prefix
        // check below remains as defense in depth.
        const queryRes = await vectorize.query(queryVector, {
          topK: limit,
          returnMetadata: true,
          filter: { tenantId: tenantId ?? 'global' },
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

        // Visibility is decided by D1, not by the index (see
        // retainStillPublished). When every match is stale the request falls
        // through to the database ranking below rather than returning empty.
        const visible = await retainStillPublished(db, matches, tenantId ?? 'global')
        if (visible.length > 0) {
          if (collectionSlug) {
            return visible.filter((m) => m.collectionSlug === collectionSlug).slice(0, limit)
          }
          return visible.slice(0, limit)
        }
        if (matches.length > 0) {
          logger.info('rag_index_all_stale_falling_back', {
            candidates: matches.length,
            tenantScope: tenantId ?? 'global',
          })
        }
      } catch (err) {
        logger.warn('vectorize_query_failed_falling_back', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // 2. Resilient fallback: Query published entries from database and rank by embedding similarity
    try {
      let filterCollectionId: string | undefined
      if (collectionSlug) {
        try {
          if (typeof collectionsRepository?.findBySlug === 'function') {
            const targetCol = await collectionsRepository.findBySlug(db, collectionSlug, tenantId)
            if (!targetCol) return []
            filterCollectionId = targetCol.id
          }
        } catch {
          // Fall through
        }
      }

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

      // Batch-resolve collection slugs in one query instead of a serialized
      // findById round-trip per entry row.
      const missingCollectionIds = [
        ...new Set(
          rows
            .map((entry) => entry.collectionId)
            .filter((collectionId): collectionId is string =>
              Boolean(collectionId) && !slugMap.has(collectionId)
            )
        ),
      ]
      if (missingCollectionIds.length > 0) {
        try {
          if (typeof collectionsRepository?.findByIds === 'function') {
            const collections = await collectionsRepository.findByIds(
              db,
              missingCollectionIds,
              tenantId
            )
            for (const col of collections) {
              slugMap.set(col.id, col.slug)
            }
          }
        } catch {
          // Ignore collection lookup failure; fall back to collectionId below.
        }
      }

      const scored: RagSearchResult[] = []
      for (const entry of rows) {
        const entryData = (entry.data ?? {}) as Record<string, unknown>
        const title = String(entryData.title || entryData.name || entry.slug || entry.id)
        const fullText = `${title} ${extractTextFromContent(entryData)}`.trim()
        if (!fullText) continue

        const entryColSlug = slugMap.get(entry.collectionId) || entry.collectionId || ''

        const entryVector = createDeterministicEmbedding(fullText)
        const score = cosineSimilarity(rankingVector, entryVector)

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
  },
}
