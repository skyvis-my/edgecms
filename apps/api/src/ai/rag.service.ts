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

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Recursively extracts plain text from entry data values, including
 * TipTap / ProseMirror JSON AST and nested fields.
 *
 * `maxChars` bounds the walk: once the budget is spent, remaining subtrees
 * are not visited at all, so a huge rich-text field costs O(cap) instead of
 * O(size). Output is identical to the unbounded walk whenever the extracted
 * text fits under the cap (join separators are not counted against it, and
 * callers slice to their own ceilings regardless).
 */
export function extractTextFromContent(
  value: unknown,
  maxChars: number = Number.POSITIVE_INFINITY
): string {
  const budget = { remaining: maxChars }
  // Ticket 42: structural caps. The char budget alone does not bound the
  // walk — a text-free container tree never spends it, and unbounded
  // recursion on a deeply nested payload throws RangeError, aborting the
  // whole RAG search (fallback catch returns []). Depth/node caps turn
  // overflow into partial text instead.
  let visitedNodes = 0
  const MAX_DEPTH = 32
  const MAX_VISITED_NODES = 8192
  const take = (text: string): string => {
    if (text.length <= budget.remaining) {
      budget.remaining -= text.length
      return text
    }
    const cut = text.slice(0, Math.max(0, budget.remaining))
    budget.remaining = 0
    return cut
  }
  const walk = (current: unknown, depth: number): string => {
    if (!current || budget.remaining <= 0) return ''
    if (depth > MAX_DEPTH || ++visitedNodes > MAX_VISITED_NODES) return ''
    if (typeof current === 'string') {
      // Ticket 42: bound the regex input by the remaining budget before the
      // two global replaces — a multi-MB HTML leaf otherwise pays O(size)
      // CPU to produce at most `remaining` chars. The +4096 slack absorbs
      // tag markup so in-budget documents extract identically.
      const inputCap = Math.max(0, budget.remaining) + 4096
      const bounded =
        current.length > inputCap ? current.slice(0, inputCap) : current
      return take(bounded.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    }
    if (typeof current === 'number' || typeof current === 'boolean') {
      return take(String(current))
    }
    if (Array.isArray(current)) {
      const parts: string[] = []
      for (const item of current) {
        if (budget.remaining <= 0 || visitedNodes > MAX_VISITED_NODES) break
        const text = walk(item, depth + 1)
        if (text) parts.push(text)
      }
      return parts.join(' ')
    }
    if (typeof current === 'object') {
      const obj = current as Record<string, unknown>
      // TipTap / ProseMirror node
      if (obj.text && typeof obj.text === 'string') {
        return take(obj.text)
      }
      const children = Array.isArray(obj.content) ? obj.content : Object.values(obj)
      const parts: string[] = []
      for (const child of children) {
        if (budget.remaining <= 0 || visitedNodes > MAX_VISITED_NODES) break
        const text = walk(child, depth + 1)
        if (text) parts.push(text)
      }
      return parts.join(' ')
    }
    return ''
  }
  return walk(value, 0)
}

/** Embedding/snippet consumers never read past this many extracted chars. */
const RAG_EXTRACTION_CHAR_BUDGET = 2048

function createDeterministicEmbedding(text: string): number[] {
  const vector = Array.from({ length: EMBEDDING_DIMENSION }, () => 0)
  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i)
    const idx = (charCode * 31 + i) % EMBEDDING_DIMENSION
    vector[idx] = ((vector[idx] ?? 0) + (charCode / 255)) % 1
  }
  const magnitude = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0)) || 1
  return vector.map((val) => Number((val / magnitude).toFixed(6)))
}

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
  }
  return null
}

async function embeddingFromCloudflareApi(
  env: Env,
  accountId: string,
  apiToken: string,
  text: string
): Promise<number[] | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`
  // One retry on transient failure (throw/timeout, 429, 5xx) with a 5s
  // timeout per attempt, mirroring the MAIN-repo getEmbedding contract.
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: [text.slice(0, 2048)] }),
        signal: controller.signal,
      })
      if (response.ok) {
        const payload = (await response.json()) as { result?: { data?: number[][] } }
        const vec = payload?.result?.data?.[0]
        if (Array.isArray(vec) && vec.length > 0) {
          return vec
        }
        return null
      }
      const retryable = response.status === 429 || response.status >= 500
      if (!retryable || attempt === 1) return null
    } catch {
      if (attempt === 1) return null
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

/**
 * Embedding with provenance: a configured AI source that fails returns null
 * (callers must NOT launder the failure into a deterministic stand-in —
 * indexing would overwrite good model vectors with character hashes, and
 * querying the index with a hash would score as noise). The deterministic
 * vector is returned ONLY when no AI source is configured at all.
 */
export async function getEmbedding(
  env: Env | undefined,
  text: string
): Promise<number[] | null> {
  const aiBinding = (env as unknown as { AI?: AiBindingRun })?.AI
  if (aiBinding && typeof aiBinding.run === 'function') {
    return embeddingFromAiBinding(aiBinding, text)
  }

  if (env?.CF_API_TOKEN && env?.CLOUDFLARE_ACCOUNT_ID) {
    return embeddingFromCloudflareApi(env, env.CLOUDFLARE_ACCOUNT_ID, env.CF_API_TOKEN, text)
  }

  return createDeterministicEmbedding(text)
}

/**
 * True only when a real model embedding source is configured. A
 * deterministic stand-in must never be written to (or queried against) the
 * shared live index: provenance mixing makes hash vectors rank as confident
 * noise once model vectors exist alongside them.
 */
export function hasModelEmbeddingSource(env: Env | undefined): boolean {
  const aiBinding = (env as unknown as { AI?: AiBindingRun })?.AI
  if (aiBinding && typeof aiBinding.run === 'function') return true
  return Boolean(env?.CF_API_TOKEN && env?.CLOUDFLARE_ACCOUNT_ID)
}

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

function clampRagLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 5
  return Math.min(20, Math.max(1, Math.floor(limit)))
}

function isWithinPublishWindow(
  row: { publishAt?: string | null; unpublishAt?: string | null },
  now: number
): boolean {
  // Unparsable non-empty timestamps fail closed (ticket 5): garbage window
  // values must not read as "inside the window" and keep serving content.
  if (row.publishAt) {
    const publishMs = Date.parse(row.publishAt)
    if (Number.isNaN(publishMs) || publishMs > now) return false
  }
  if (row.unpublishAt) {
    const unpublishMs = Date.parse(row.unpublishAt)
    if (Number.isNaN(unpublishMs) || unpublishMs <= now) return false
  }
  return true
}

/**
 * Defense in depth: Vectorize is an async projection of D1 and can lag
 * reality. Re-read candidates under the tenant scope and keep only rows
 * still published inside their publish/unpublish windows. Any failure to
 * verify (read error, missing findByIds) fails closed to "nothing visible"
 * so the caller falls through to the authoritative DB ranking.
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
    return []
  }

  let rows: Array<{
    id: string
    status: string
    slug?: string | null
    collectionId?: string | null
    data?: Record<string, unknown> | null
    publishAt?: string | null
    unpublishAt?: string | null
  }>
  try {
    rows = await entriesRepository.findByIds(db, ids, tenantScope)
  } catch (err) {
    logger.warn('rag_visibility_recheck_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }

  const now = Date.now()
  const publishedRows = rows.filter(
    (row) => row.status === 'published' && isWithinPublishWindow(row, now)
  )
  const published = new Set(publishedRows.map((row) => row.id))

  // Hydrate title/snippet/collectionSlug from D1 (mirrors MAIN): index
  // metadata is a lagging projection and must not serve stale text.
  const rowById = new Map(publishedRows.map((row) => [row.id, row]))
  const collectionSlugById = new Map<string, string>()
  const collectionIds = [
    ...new Set(
      publishedRows
        .map((row) => row.collectionId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ]
  if (collectionIds.length > 0 && typeof collectionsRepository?.findByIds === 'function') {
    try {
      const collections = await collectionsRepository.findByIds(db, collectionIds, tenantScope)
      for (const col of collections) collectionSlugById.set(col.id, col.slug)
    } catch {
      // Slug hydration is best-effort; metadata values remain as fallback.
    }
  }

  return matches
    .filter((match) => published.has(match.entryId))
    .map((match) => {
      const row = rowById.get(match.entryId)
      if (!row) return match
      const entryData = (row.data ?? {}) as Record<string, unknown>
      const title = String(entryData.title || entryData.name || row.slug || row.id)
      const snippet = extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET).slice(0, 300)
      return {
        ...match,
        title: title || match.title,
        snippet,
        collectionSlug: collectionSlugById.get(row.collectionId ?? '') ?? match.collectionSlug,
      }
    })
}

async function searchVectorizeIndex(params: {
  db: Database
  env: Env | undefined
  queryVector: number[]
  tenantScope: string
  collectionSlug?: string
  limit: number
}): Promise<RagSearchResult[] | null> {
  const { db, env, queryVector, tenantScope, collectionSlug, limit } = params

  const vectorize = env?.ASSET_VECTORS as unknown as {
    query?: (
      vector: number[],
      options?: { topK?: number; filter?: Record<string, unknown>; returnMetadata?: boolean }
    ) => Promise<{ matches?: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> }>
  } | undefined
  if (!vectorize || typeof vectorize.query !== 'function') return null

  try {
    // Overfetch: the visibility re-check and slug filter shrink candidates
    // after the query; the caller backfills from D1 when still short.
    const queryRes = await vectorize.query(queryVector, {
      topK: Math.min(100, Math.max(limit * 3, 20)),
      returnMetadata: true,
      filter: { tenantId: tenantScope, kind: 'content' },
    })

    const matches = (queryRes.matches ?? [])
      .filter((m) => m.id.startsWith(`content:${tenantScope}:`))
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
    const visible = await retainStillPublished(db, matches, tenantScope)
    if (collectionSlug) {
      return visible.filter((m) => m.collectionSlug === collectionSlug)
    }
    return visible
  } catch (err) {
    logger.warn('vectorize_query_failed_falling_back', {
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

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
  }
  slug = slug || entry.collectionId || ''
  if (slug) slugMap.set(entry.collectionId, slug)
  return slug
}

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
    // Ticket 42: a lookup FAILURE must fail closed. Returning undefined made
    // the caller fetch ALL collections unfiltered and serve cross-collection
    // rows for a slug-scoped query. Only a capability-less repository
    // (findBySlug absent, test stubs) keeps the undefined passthrough.
    return null
  }
  return undefined
}

async function searchDatabaseFallback(params: {
  db: Database
  cleanQuery: string
  tenantScope: string
  collectionSlug?: string
  limit: number
}): Promise<RagSearchResult[]> {
  const { db, cleanQuery, tenantScope, collectionSlug, limit } = params
  try {
    const filterCollectionId = await resolveFilterCollectionId(db, collectionSlug, tenantScope)
    if (filterCollectionId === null) return []

    const entriesResult = await entriesRepository.findAll(db, {
      tenantId: tenantScope,
      collectionId: filterCollectionId,
      status: 'published',
      perPage: Math.max(limit * 3, 20),
      // Fallback pool reads rows only; a full count per search is waste (W4-03).
      skipCount: true,
    })

    const rows = Array.isArray(entriesResult) ? entriesResult : (entriesResult?.rows ?? [])
    const slugMap = new Map<string, string>()
    if (collectionSlug && filterCollectionId) {
      slugMap.set(filterCollectionId, collectionSlug)
    }

    // Hash-vs-hash: DB ranking always compares deterministic vectors,
    // whatever provenance the query embedding had.
    const dbQueryVector = createDeterministicEmbedding(cleanQuery)
    const scored: RagSearchResult[] = []
    for (const entry of rows) {
      const entryData = (entry.data ?? {}) as Record<string, unknown>
      const title = String(entryData.title || entryData.name || entry.slug || entry.id)
      const fullText = `${title} ${extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET)}`.trim()
      if (!fullText) continue

      let entryColSlug = slugMap.get(entry.collectionId)
      if (!entryColSlug) {
        entryColSlug = await resolveEntryCollectionSlug(db, entry, tenantScope, slugMap)
      }

      // Ticket 42: defense in depth — when the repository cannot resolve
      // the slug (capability-less passthrough), the resolved per-entry
      // slug is the only filter left; a fake-slug cache entry (collection
      // id) never matches a real slug, so unresolved rows drop out.
      if (collectionSlug && entryColSlug !== collectionSlug) continue

      if (!isWithinPublishWindow(entry, Date.now())) continue

      const entryVector = createDeterministicEmbedding(fullText)
      const score = cosineSimilarity(dbQueryVector, entryVector)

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
  async indexPublishedEntry(
    db: Database,
    env: Env | undefined,
    entryId: string,
    tenantId?: string
  ): Promise<boolean> {
    try {
      if (!(await isTenantAiEnabled({ db, workerEnv: env, tenantId }))) {
        return false
      }
      const tenantScope = tenantId?.trim() || 'global'
      const entry = await entriesRepository.findById(db, entryId, tenantScope)
      if (!entry || entry.status !== 'published') {
        return false
      }
      if (!isWithinPublishWindow(entry, Date.now())) {
        // Future-window or expired rows must not be indexed: the embedding
        // spend is wasted and a stale vector can outlive the window.
        return false
      }

      const collection = await collectionsRepository.findById(db, entry.collectionId, tenantScope)
      const collectionSlug = collection?.slug ?? entry.collectionId

      const entryData = (entry.data ?? {}) as Record<string, unknown>
      const title = String(entryData.title || entryData.name || entry.slug || entry.id)
      const fullText = `${title} ${extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET)}`.trim()

      if (!fullText) return false

      const vectorId = `content:${tenantScope}:${entryId}`

      // Binding resolves BEFORE any embedding spend: with no index bound,
      // the paid embedding was computed and discarded.
      const vectorize = env?.ASSET_VECTORS as unknown as {
        upsert?: (vectors: Array<{ id: string; values: number[]; metadata?: Record<string, unknown> }>) => Promise<unknown>
        getByIds?: (ids: string[]) => Promise<Array<{ id: string; metadata?: Record<string, unknown> }>>
      } | undefined
      if (!vectorize || typeof vectorize.upsert !== 'function') {
        logger.warn('rag_index_skipped_vectorize_unbound', { entryId })
        return false
      }

      // Unchanged-content guard: status-only edits and re-publish of the
      // same content re-embedded identical text on every save. Fail-open.
      const contentHash = await sha256Hex(`${tenantScope}|${collectionSlug}|${fullText}`)
      try {
        const existing = await vectorize.getByIds?.([vectorId])
        if (existing?.[0]?.metadata?.contentHash === contentHash) return true
      } catch {
      }

      const vector = await getEmbedding(env, fullText)
      if (!vector) {
        logger.warn('rag_index_skipped_embedding_unavailable', { entryId })
        return false
      }
      if (!hasModelEmbeddingSource(env)) {
        // Deterministic stand-in (no AI source configured): never write hash
        // vectors into the shared live index — provenance mixing makes them
        // rank as confident noise once model vectors exist. DB hash-vs-hash
        // search still covers retrieval. (Asset path refuses this too.)
        logger.warn('rag_index_skipped_deterministic_embedding', { entryId })
        return false
      }
      await vectorize.upsert([
          {
            id: vectorId,
            values: vector,
            metadata: {
              // Kind stamp: this index is shared with asset vectors, which
              // also carry tenantId — without `kind`, neither query filter
              // can keep the other namespace out of its topK server-side.
              kind: 'content',
              contentHash,
              entryId,
              collectionSlug,
              title: title.slice(0, 100),
              snippet: fullText.slice(0, 300),
              tenantId: tenantScope,
            },
          },
        ])

      return true
    } catch (err) {
      logger.warn('rag_indexing_failed', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  async removePublishedEntry(
    env: Env | undefined,
    entryId: string,
    tenantId?: string
  ): Promise<boolean> {
    const vectorId = `content:${tenantId?.trim() || 'global'}:${entryId}`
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

  async searchRag(params: {
    db: Database
    env: Env | undefined
    query: string
    tenantId?: string
    collectionSlug?: string
    limit?: number
  }): Promise<RagSearchResult[]> {
    const { db, env, query, tenantId, collectionSlug } = params
    const limit = clampRagLimit(params.limit)
    const tenantScope = tenantId?.trim() || 'global'
    const cleanQuery = query.trim()
    if (!cleanQuery) return []
    if (!(await isTenantAiEnabled({ db, workerEnv: env, tenantId }))) return []

    const queryVector = await getEmbedding(env, cleanQuery)

    let partialIndexHits: RagSearchResult[] | null = null
    // Provenance gate: never query the live index with a deterministic
    // stand-in vector (no model source configured) — it scores as noise
    // against model vectors and noise hits would suppress DB ranking.
    if (queryVector && hasModelEmbeddingSource(env)) {
      const vectorResults = await searchVectorizeIndex({
        db,
        env,
        queryVector,
        tenantScope,
        collectionSlug,
        limit,
      })
      if (vectorResults && vectorResults.length >= limit) {
        return vectorResults.slice(0, limit)
      }
      if (vectorResults && vectorResults.length > 0) {
        partialIndexHits = vectorResults
      }
    } else if (!queryVector) {
      logger.warn('rag_query_embedding_unavailable_falling_back', { tenantScope })
    }

    const dbResults = await searchDatabaseFallback({
      db,
      cleanQuery,
      tenantScope,
      collectionSlug,
      limit,
    })
    if (!partialIndexHits || partialIndexHits.length === 0) return dbResults
    const merged = [...partialIndexHits]
    const seen = new Set(merged.map((m) => m.entryId))
    for (const row of dbResults) {
      if (merged.length >= limit) break
      if (!seen.has(row.entryId)) {
        merged.push(row)
        seen.add(row.entryId)
      }
    }
    return merged.slice(0, limit)
  },
}
