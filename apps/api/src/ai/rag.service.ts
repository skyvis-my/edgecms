import type { Database } from '@/database/db'
import { isTenantAiEnabled } from './ai-access'
import type { Env } from '@/env'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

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
const RAG_TITLE_MAX_CHARS = 512

function resolveDisplayTitle(
  entryData: Record<string, unknown>,
  fallbacks: Array<string | null | undefined>
): string {
  const pick = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      for (const localeValue of Object.values(value as Record<string, unknown>)) {
        if (typeof localeValue === 'string' && localeValue.length > 0) return localeValue
      }
    }
    return ''
  }
  const raw = pick(entryData.title) || pick(entryData.name)
  const resolved = raw || fallbacks.find((f) => typeof f === 'string' && f.length > 0) || ''
  return resolved.slice(0, RAG_TITLE_MAX_CHARS)
}

export function extractTextFromContent(
  value: unknown,
  maxChars: number = Number.POSITIVE_INFINITY
): string {
  const budget = { remaining: maxChars, truncated: false }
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
    budget.truncated = true
    const cut = text.slice(0, Math.max(0, budget.remaining))
    budget.remaining = 0
    return cut
  }
  const walk = (current: unknown, depth: number): string => {
    // R28 P3 (A76): exact-fit exhaustion with content remaining is still
      // truncation — flag it instead of breaking silently at the guard.
      if (!current || budget.remaining <= 0) {
        if (current && budget.remaining <= 0) budget.truncated = true
        return ''
      }
    if (depth > MAX_DEPTH || ++visitedNodes > MAX_VISITED_NODES) {
      budget.truncated = true
      return ''
    }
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
  const extracted = walk(value, 0)
  // R27 P3: extraction truncation was silent — the indexed text could be a
  // prefix of the entry with no signal. Warn + count once per call.
  if (budget.truncated) {
    logger.warn('rag_extraction_truncated', { maxChars })
    incrementMetric('rag_extraction_truncated_total', {})
  }
  return extracted
}

/** Embedding/snippet consumers never read past this many extracted chars. */
const RAG_EXTRACTION_CHAR_BUDGET = 2048

function createDeterministicEmbedding(
  text: string,
  vector: number[] = []
): number[] {
  vector.length = EMBEDDING_DIMENSION
  vector.fill(0)
  for (let i = 0; i < text.length; i++) {
    const charCode = text.charCodeAt(i)
    const idx = (charCode * 31 + i) % EMBEDDING_DIMENSION
    vector[idx] = ((vector[idx] ?? 0) + charCode / 255) % 1
  }
  const magnitude = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0)) || 1
  for (let i = 0; i < vector.length; i++) {
    if (!vector[i]) continue
    const normalized = vector[i]! / magnitude
    const scaled = normalized * 1_000_000
    // Values are nonnegative. Only an exact half after scaling might
    // have rounded across a decimal tie, so preserve toFixed there.
    const rounded = Math.round(scaled)
    vector[i] = rounded - scaled === 0.5
      ? Number(normalized.toFixed(6))
      : rounded / 1_000_000
  }
  return vector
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
      const title = resolveDisplayTitle(entryData, [row.slug, row.id])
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

export const ragService = {
  async indexPublishedEntry(
    db: Database,
    env: Env | undefined,
    entryId: string,
    tenantId?: string
  ): Promise<boolean> {
    try {
      // Vectorize binding resolves BEFORE any embedding spend: with no index
      // bound, the paid embedding was computed and discarded.
      const vectorize = env?.ASSET_VECTORS as unknown as {
        upsert?: (vectors: Array<{ id: string; values: number[]; metadata?: Record<string, unknown> }>) => Promise<unknown>
        getByIds?: (ids: string[]) => Promise<Array<{ id: string; metadata?: Record<string, unknown> }>>
      } | undefined
      if (!vectorize || typeof vectorize.upsert !== 'function') {
        logger.warn('rag_index_skipped_vectorize_unbound', { entryId })
        return false
      }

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

      if (!hasModelEmbeddingSource(env)) {
        // Deterministic stand-in (no AI source configured): never write hash
        // vectors into the shared live index — provenance mixing makes them
        // rank as confident noise once model vectors exist. DB hash-vs-hash
        // search still covers retrieval. (Asset path refuses this too.)
        logger.warn('rag_index_skipped_deterministic_embedding', { entryId })
        return false
      }

      const collection = await collectionsRepository.findById(db, entry.collectionId, tenantScope)
      const collectionSlug = collection?.slug ?? entry.collectionId

      const entryData = (entry.data ?? {}) as Record<string, unknown>
      const title = resolveDisplayTitle(entryData, [entry.slug, entry.id])
      const fullText = `${title} ${extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET)}`.trim()

      if (!fullText) return false

      const vectorId = `content:${tenantScope}:${entryId}`

      // Unchanged-content guard: status-only edits and re-publish of the
      // same content re-embedded identical text on every save. Fail-open.
      const contentHash = await sha256Hex(`${tenantScope}|${collectionSlug}|${fullText}`)
      try {
        const existing = await vectorize.getByIds?.([vectorId])
        if (existing?.[0]?.metadata?.contentHash === contentHash) return true
      } catch {
      }

      // R33 P2 (#9): bounded retries for transient embedding/Vectorize
      // failures (MAIN parity) — the deferred caller runs this exactly
      // once; the cron sweep is the backstop for longer outages.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const vector = await getEmbedding(env, fullText)
          if (!vector) {
            logger.warn('rag_index_skipped_embedding_unavailable', { entryId })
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
        } catch (attemptError) {
          if (attempt === 3) throw attemptError
          logger.warn('rag_index_retrying', {
            entryId,
            attempt,
            error: attemptError instanceof Error ? attemptError.message : String(attemptError),
          })
          await new Promise((resolve) => setTimeout(resolve, attempt * 250))
        }
      }
      return false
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
    // R28 P3 (A57, MAIN parity): cap query length before embed spends.
    const cleanQuery = query.trim().slice(0, 512)
    if (!cleanQuery) return []
    // R28 P2 (A22, MAIN parity): AI-off gates only the Vectorize leg — the
    // D1 fallback below still serves deterministic ranking.
    const aiEnabled = await isTenantAiEnabled({ db, workerEnv: env, tenantId })

    const canQuery =
      aiEnabled &&
      typeof env?.ASSET_VECTORS?.query === 'function' &&
      hasModelEmbeddingSource(env)
    const queryVector = canQuery ? await getEmbedding(env, cleanQuery) : null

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
    } else if (canQuery && !queryVector) {
      logger.warn('rag_query_embedding_unavailable_falling_back', { tenantScope })
    }

    try {
      const { rows } = await entriesRepository.findRagCandidates(db, {
        tenantId: tenantScope,
        collectionSlug,
        limit,
      })
      if (!rows.length) return partialIndexHits ?? []

      // Hash-vs-hash: the DB ranking always compares deterministic vectors,
      // whatever provenance the query embedding had (see searchRag head).
      const dbQueryVector = createDeterministicEmbedding(cleanQuery)
      const scratch: number[] = []
      const scored: RagSearchResult[] = []
      const seen = new Set(partialIndexHits?.map((hit) => hit.entryId))
      const remaining = limit - (partialIndexHits?.length ?? 0)
      const fallbackNow = Date.now()
      for (const entry of rows) {
        // The fallback is the path taken exactly when the index is stale or
        // unavailable, so it must honor the same publish windows as the
        // vector path's retain check — status alone would serve rows past
        // unpublishAt (missed scheduler flip) or before publishAt.
        if (entry.status !== 'published' || !isWithinPublishWindow(entry, fallbackNow)) continue
        if (seen.has(entry.id) || (collectionSlug && entry.collectionSlug !== collectionSlug)) continue
        const entryData = (entry.data ?? {}) as Record<string, unknown>
        const title = resolveDisplayTitle(entryData, [entry.slug, entry.id])
        const fullText = `${title} ${extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET)}`.trim()
        if (!fullText) continue

        const entryVector = createDeterministicEmbedding(fullText, scratch)
        const score = Number(cosineSimilarity(dbQueryVector, entryVector).toFixed(4))
        // Insert after ties, preserving the previous stable sort. Retain
        // snippets for at most 20 winners instead of all candidates.
        let rank = scored.length
        while (rank > 0 && scored[rank - 1]!.score < score) rank--
        if (rank >= remaining) continue
        scored.splice(rank, 0, {
          entryId: entry.id,
          collectionSlug: entry.collectionSlug,
          title,
          snippet: fullText.slice(0, 200),
          score,
        })
        if (scored.length > remaining) scored.pop()
      }
      return partialIndexHits ? [...partialIndexHits, ...scored] : scored
    } catch (err) {
      // R28 P3 (A79, MAIN parity): fallback failures are visible, not [].
      logger.error('rag_search_fallback_failed', {
        tenantScope,
        error: err instanceof Error ? err.message : String(err),
      })
      incrementMetric('rag_search_fallback_failures_total', {})
      return []
    }
  },
}

// R33 P2 (#9): MAIN-parity reindex backstop — publish-time indexing failures
// (transient Vectorize/embedding outages beyond the retry loop) otherwise
// lose semantic-search coverage until the entry is republished.

type SweepCursor = { updatedAt: string; id: string }

/**
 * R41 PE-101: KV-persisted (updatedAt, id) page cursor for the cron
 * sweeps. Without it every tick re-processed the same bounded window
 * and starved the rest of the corpus. Best-effort: no KV binding ⇒
 * null cursor ⇒ first page only.
 */
async function readSweepCursor(
  env: Env | undefined,
  key: string
): Promise<SweepCursor | null> {
  try {
    const kv = (env as { CACHE?: KVNamespace } | undefined)?.CACHE
    if (!kv || typeof kv.get !== 'function') return null
    const raw = await kv.get(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SweepCursor>
    return typeof parsed.updatedAt === 'string' && typeof parsed.id === 'string'
      ? { updatedAt: parsed.updatedAt, id: parsed.id }
      : null
  } catch (err) {
    logger.warn('sweep_cursor_read_failed', {
      key,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

async function advanceSweepCursor(
  env: Env | undefined,
  key: string,
  targets: Array<{ id: string; updatedAt?: unknown }>,
  limit: number,
  firstFailureIndex?: number
): Promise<void> {
  try {
    const kv = (env as { CACHE?: KVNamespace } | undefined)?.CACHE
    if (!kv) return
    // R42 PE-146: never advance past the first failed target — the
    // cursor stops at the last consecutive success so the next tick
    // retries the failure promptly instead of stranding it until wrap.
    if (firstFailureIndex !== undefined) {
      if (firstFailureIndex === 0) {
        // No progress this tick: keep the cursor on a full page (retry
        // the same window); on a short page the pass ended, so reset.
        if (targets.length < limit && typeof kv.delete === 'function') {
          await kv.delete(key)
        }
        return
      }
      const lastOk = targets[firstFailureIndex - 1]
      if (lastOk && typeof lastOk.updatedAt === 'string') {
        await kv.put(key, JSON.stringify({ updatedAt: lastOk.updatedAt, id: lastOk.id }))
      }
      return
    }
    const last = targets[targets.length - 1]
    if (targets.length >= limit && last && typeof last.updatedAt === 'string') {
      await kv.put(key, JSON.stringify({ updatedAt: last.updatedAt, id: last.id }))
    } else if (typeof kv.delete === 'function') {
      // Short page ⇒ pass complete; next tick restarts from the corpus head.
      await kv.delete(key)
    }
  } catch (err) {
    logger.warn('sweep_cursor_advance_failed', {
      key,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const RAG_SWEEP_CURSOR_KEY = 'cron-sweep:rag-reindex'

/**
 * R41 PE-101: pages ALL published entries ascending behind a KV cursor
 * so repeated ticks drain the corpus; unchanged content short-circuits
 * on the stored contentHash guard.
 */
export async function sweepRagReindex(
  db: Database,
  env: Env | undefined,
  limit = 25
): Promise<{ attempted: number; indexed: number }> {
  const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25))
  const cursor = await readSweepCursor(env, RAG_SWEEP_CURSOR_KEY)
  const targets = await entriesRepository.findRecentlyPublished(db, boundedLimit, cursor)
  let indexed = 0
  let firstFailureIndex: number | undefined
  for (const [idx, target] of targets.entries()) {
    if (await ragService.indexPublishedEntry(db, env, target.id, target.tenantId)) {
      indexed++
    } else if (firstFailureIndex === undefined) {
      firstFailureIndex = idx
    }
  }
  await advanceSweepCursor(env, RAG_SWEEP_CURSOR_KEY, targets, boundedLimit, firstFailureIndex)
  logger.info('rag_reindex_sweep_done', { attempted: targets.length, indexed })
  return { attempted: targets.length, indexed }
}
