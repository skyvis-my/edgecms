import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { eq } from 'drizzle-orm'
import { collections, entries } from '@/database/schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import { buildPublicVisibilityConditions } from '@/entries/visibility'
import { collectionsRepository } from '@/collections/collections.repository'
import { logger } from '@/observability/logger'
import {
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL,
  createDeterministicEmbedding,
  extractStrictEmbedding,
  fetchModelEmbedding,
  isEmbeddingConfigured,
} from './embedding'

export type RagSearchResult = {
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
/**
 * Display title for RAG metadata/results (W5-06 P3 + locale maps).
 *
 * `title`/`name` may be locale maps (`{en: "Hello"}`) — String() on those
 * yields "[object Object]" in metadata and embedding text. Resolve a string
 * value instead (first string entry), and cap at 512 chars: editor-controlled
 * titles are repaid per index and per fallback-search row.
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

/**
 * Computes cosine similarity between two numeric vectors.
 */
function clampRagLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return 5
  return Math.min(20, Math.max(1, Math.floor(limit)))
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
  if (isEmbeddingConfigured(env)) {
    // One retry on transient failure lives in fetchModelEmbedding; the warn
    // hooks preserve this module's rag-prefixed log events.
    const outcome = await fetchModelEmbedding(env as NonNullable<typeof env>, text, {
      maxInputChars: 2048,
      extract: extractStrictEmbedding,
      expectedDimension: EMBEDDING_DIMENSION,
      hooks: {
        onHttpFailure: (status) =>
          logger.warn('rag_embedding_request_failed', { status, model: EMBEDDING_MODEL }),
        onUnusable: () => logger.warn('rag_embedding_response_unusable', { model: EMBEDDING_MODEL }),
        onThrow: (err) =>
          logger.warn('rag_embedding_request_threw', {
            error: err instanceof Error ? err.message : String(err),
          }),
      },
    })
    return outcome.status === 'ok' ? outcome.vector : null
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

  const vectorId = `content:${scope?.trim() || 'global'}:${entryId}`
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

function isWithinPublishWindow(
  row: { publishAt?: string | null; unpublishAt?: string | null },
  now: number
): boolean {
  // Unparsable non-empty timestamps fail closed (ticket 5): a malformed
  // publishAt/unpublishAt must not read as "inside the window", or taken-down
  // content keeps serving. Writers store ISO strings, so garbage here means
  // corruption or hand-edited rows — visibility loses, not wins.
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
 * Defense in depth for `searchRag`: Vectorize is an async projection of D1 and
 * can always lag reality (a missed teardown, a direct SQL write, an in-flight
 * unpublish). Re-read the candidate ids under the caller's tenant scope and
 * keep only rows that are STILL published, so a stale vector can never serve a
 * title/snippet for content that is no longer public.
 *
 * A read that ERRORS — or a driver that does not expose `findByIds` at all —
 * yields "nothing is visible" (the caller then falls through to the database
 * ranking, which is authoritative by construction) rather than trusting the
 * index. Visibility also honors the publish/unpublish windows, not just
 * status: a published row past its unpublishAt is not public content.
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
    // Fail closed: without a D1 re-read there is no way to know the index
    // matches reality, so nothing is visible (caller falls back to DB).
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
  const dropped = matches.filter((match) => !published.has(match.entryId))
  if (dropped.length > 0) {
    // Means the index still carries content D1 no longer publishes: teardown
    // missed a path. Surface it instead of silently filtering forever.
    logger.warn('rag_stale_vectors_filtered', {
      entryIds: dropped.map((match) => match.entryId).join(','),
      tenantScope,
    })
  }

  // Hydrate title/snippet/collectionSlug from D1 (slice11 P3-5): index
  // metadata is a lagging projection, so a hit must never serve a stale
  // title/snippet for content that changed since indexing. One batched
  // collections read resolves slugs for the surviving rows only.
  const rowById = new Map(publishedRows.map((row) => [row.id, row]))
  const collectionSlugById = new Map<string, string>()
  const missingCollectionIds = [
    ...new Set(
      publishedRows
        .map((row) => row.collectionId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ]
  if (missingCollectionIds.length > 0 && typeof collectionsRepository?.findByIds === 'function') {
    try {
      const collections = await collectionsRepository.findByIds(
        db,
        missingCollectionIds,
        tenantScope
      )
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
      // Ticket 42: never fall back to the index-time metadata snippet. When
      // D1 text is emptied by an edit, serving match.snippet would quote
      // pre-edit content the teardown contract says is gone.
      const snippet = extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET).slice(
        0,
        300
      )
      return {
        ...match,
        title: title || match.title,
        snippet,
        collectionSlug:
          collectionSlugById.get(row.collectionId ?? '') ?? match.collectionSlug,
      }
    })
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
      const title = resolveDisplayTitle(entryData, [entry.slug, entry.id])
      const fullText = `${title} ${extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET)}`.trim()

      if (!fullText) return false

      const vectorId = `content:${tenantScope}:${entryId}`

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

      // Unchanged-content guard: status-only edits and re-publish of the same
      // content re-embedded identical text on every save. Fail-open: any
      // getByIds error embeds exactly as before.
      const contentHash = await sha256Hex(`${tenantScope}|${collectionSlug}|${fullText}`)
      try {
        const existing = await vectorize.getByIds?.([vectorId])
        if (existing?.[0]?.metadata?.contentHash === contentHash) return true
      } catch {
        // Fall through to embedding.
      }

      const vector = await getEmbedding(env, fullText)
      if (!vector) {
        // Configured AI that did not answer. Writing the deterministic stand-in
        // here would overwrite a good vector with a character hash and still
        // report success, so the write is skipped and the caller sees `false`.
        logger.warn('rag_index_skipped_embedding_unavailable', { entryId })
        return false
      }
      if (!isEmbeddingConfigured(env)) {
        // Deterministic stand-in (no AI source configured): writing it into
        // the shared live index would mix provenance with model vectors —
        // after credentials arrive, hash vectors rank as confident noise and
        // a later publish silently overwrites good vectors. Skip the write;
        // DB hash-vs-hash search still covers retrieval meanwhile. (The
        // asset vector path has always refused this write.)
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
    const { db, env, query, tenantId, collectionSlug } = params
    const limit = clampRagLimit(params.limit)
    const tenantScope = tenantId?.trim() || 'global'
    // Cap the search query before any embedding walk: the deterministic
    // embedder hashes every char, and MCP callers pass the query uncapped
    // (W5-06 P3). Asset search caps at 512 the same way.
    const cleanQuery = query.trim().slice(0, 512)
    if (!cleanQuery) return []

    const queryVector = await getEmbedding(env, cleanQuery)
    // A failed embedding is never queried against the index: the index holds model
    // vectors, so a deterministic stand-in would score as noise and the confident
    // 4-decimal results would be meaningless. The database ranking below always
    // scores hash-vs-hash (deterministic query vector against deterministic
    // entry vectors) regardless of how the query itself was embedded — mixing
    // a model query vector into that comparison ranks by noise.
    if (!queryVector) {
      logger.warn('rag_query_embedding_unavailable_falling_back', {
        tenantScope,
      })
    }

    // 1. If Vectorize binding is available, perform vector similarity search
    const vectorize = env?.ASSET_VECTORS as unknown as {
      query?: (
        vector: number[],
        options?: { topK?: number; filter?: Record<string, unknown>; returnMetadata?: boolean }
      ) => Promise<{ matches?: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> }>
    } | undefined

    let partialIndexHits: RagSearchResult[] | null = null
    // Provenance gate: a deterministic query vector (no AI source
    // configured) must never be queried against the live index — it scores
    // as noise against model vectors, and noise hits at `limit` would
    // suppress the authoritative DB ranking below.
    if (queryVector && isEmbeddingConfigured(env) && vectorize && typeof vectorize.query === 'function') {
      try {
        // Tenant isolation at the index layer: metadata.tenantId is written by
        // indexPublishedEntry ('global' when unscoped). Filter server-side so
        // other tenants' vectors never enter the candidate set; the id-prefix
        // check below remains as defense in depth.
        // Overfetch: visibility re-check and the optional collection filter
        // shrink the candidate set after the query, so ask the index for far
        // more than `limit` and backfill from D1 when still short.
        const topK = Math.min(100, Math.max(limit * 3, 20))
        const queryRes = await vectorize.query(queryVector, {
          topK,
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

        // Visibility is decided by D1, not by the index (see
        // retainStillPublished). When every match is stale the request falls
        // through to the database ranking below rather than returning empty.
        const visible = await retainStillPublished(db, matches, tenantScope)
        const indexHits = collectionSlug
          ? visible.filter((m) => m.collectionSlug === collectionSlug)
          : visible
        if (indexHits.length >= limit) {
          return indexHits.slice(0, limit)
        }
        if (indexHits.length > 0) {
          partialIndexHits = indexHits
        } else if (matches.length > 0) {
          logger.info('rag_index_all_stale_falling_back', {
            candidates: matches.length,
            tenantScope,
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
            const targetCol = await collectionsRepository.findBySlug(db, collectionSlug, tenantScope)
            if (!targetCol) return partialIndexHits ?? []
            filterCollectionId = targetCol.id
          }
        } catch {
          // Fall through
        }
      }

      // Window-filtered pooled fallback (W5-06 P2): the old single page of
      // the newest max(limit*3, 20) published rows made every older entry
      // unreachable and let out-of-window rows burn pool slots before the
      // JS window check. Publish-window conditions now run in SQL (same
      // builder as the public read path), and pages of 100 accumulate up to
      // a 500-row candidate pool so ranking sees far more than the newest
      // page. The JS isWithinPublishWindow check below stays as the
      // fail-closed guard for unparsable stored dates (SQL compares
      // lexically).
      const visibilityNowIso = new Date().toISOString()
      const FALLBACK_PAGE_SIZE = 100
      const FALLBACK_MAX_POOL = 500
      const rows: EntryRow[] = []
      for (let page = 1; rows.length < FALLBACK_MAX_POOL; page++) {
        const entriesResult = await entriesRepository.findAll(db, {
          tenantId: tenantScope,
          collectionId: filterCollectionId,
          status: 'published',
          page,
          perPage: FALLBACK_PAGE_SIZE,
          extraConditions: buildPublicVisibilityConditions(visibilityNowIso),
          // Fallback pool reads rows only; a full count per search is waste (W4-03).
          skipCount: true,
        })
        const pageRows = Array.isArray(entriesResult) ? entriesResult : (entriesResult?.rows ?? [])
        rows.push(...pageRows)
        if (pageRows.length < FALLBACK_PAGE_SIZE) break
      }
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
              tenantScope
            )
            for (const col of collections) {
              slugMap.set(col.id, col.slug)
            }
          }
        } catch {
          // Ignore collection lookup failure; fall back to collectionId below.
        }
      }

      // Hash-vs-hash: the DB ranking always compares deterministic vectors,
      // whatever provenance the query embedding had (see searchRag head).
      const dbQueryVector = createDeterministicEmbedding(cleanQuery)
      const scored: RagSearchResult[] = []
      const fallbackNow = Date.now()
      for (const entry of rows) {
        // The fallback is the path taken exactly when the index is stale or
        // unavailable, so it must honor the same publish windows as the
        // vector path's retain check — status alone would serve rows past
        // unpublishAt (missed scheduler flip) or before publishAt.
        if (entry.status !== 'published' || !isWithinPublishWindow(entry, fallbackNow)) continue
        const entryData = (entry.data ?? {}) as Record<string, unknown>
        const title = resolveDisplayTitle(entryData, [entry.slug, entry.id])
        const fullText = `${title} ${extractTextFromContent(entryData, RAG_EXTRACTION_CHAR_BUDGET)}`.trim()
        if (!fullText) continue

        const entryColSlug = slugMap.get(entry.collectionId) || entry.collectionId || ''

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
      if (!partialIndexHits || partialIndexHits.length === 0) {
        return scored.slice(0, limit)
      }
      // Backfill: index hits keep their (model) ranking; DB rows fill the
      // remaining slots in hash-rank order, deduped by entry. When a slug
      // filter could not be resolved to a collection, only DB rows whose
      // resolved slug matches may append (others may belong to any
      // collection) — the already-verified index hits still stand.
      const merged = [...partialIndexHits]
      const seen = new Set(merged.map((m) => m.entryId))
      const appendable =
        collectionSlug && !filterCollectionId
          ? scored.filter((row) => row.collectionSlug === collectionSlug)
          : scored
      for (const row of appendable) {
        if (merged.length >= limit) break
        if (!seen.has(row.entryId)) {
          merged.push(row)
          seen.add(row.entryId)
        }
      }
      return merged.slice(0, limit)
    } catch {
      return []
    }
  },
}
