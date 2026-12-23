import { sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { extractTextFromContent } from '@/ai/rag.service'
import { logger } from '@/observability/logger'
import { collectionsRepository, type CollectionRow } from '@/collections/collections.repository'
import type { Env } from '@/env'
import { entriesRepository } from '@/entries/entries.repository'


// R28 P2 (A9): per-entry serialization for FTS mutations. The service leg
// and handler/effects legs both schedule syncs for the same entry; without
// serialization their remove-then-insert sequences interleave and leave
// duplicate rows (no uniqueness constraint on entries_fts).
const ftsEntryChains = new Map<string, Promise<unknown>>()
function enqueueFtsEntryOp<T>(key: string, op: () => Promise<T>): Promise<T> {
  const prev = ftsEntryChains.get(key) ?? Promise.resolve()
  const run = prev.then(op, op)
  ftsEntryChains.set(key, run)
  const cleanup = () => {
    if (ftsEntryChains.get(key) === run) ftsEntryChains.delete(key)
  }
  void run.then(cleanup, cleanup)
  return run
}

/** R28 P2 (A75, MAIN parity): quoted-prefix terms only — FTS5 operators
 *  (NEAR/AND/OR/NOT, column filters, grouping) degrade to plain terms. */
export const FTS_QUERY_MAX_CHARS = 512
export const FTS_QUERY_MAX_TERMS = 16
export function buildFtsMatchQuery(q: string): string {
  const terms = q.slice(0, FTS_QUERY_MAX_CHARS).match(/[\p{L}\p{N}_]+/gu) ?? []
  const unique = [...new Set(terms)].slice(0, FTS_QUERY_MAX_TERMS)
  return unique.map((term) => `"${term.replace(/"/g, '""')}"*`).join(' ')
}

function resolveFtsTitle(entryData: Record<string, unknown>, fallback: string): string {
  const pick = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
      for (const v of Object.values(value as Record<string, unknown>)) {
        if (typeof v === 'string' && v.length > 0) return v
      }
    }
    return ''
  }
  // R28 P3 (A57): drop the locale-map "[object Object]" title + cap length.
  return (pick(entryData.title) || pick(entryData.name) || fallback).slice(0, 512)
}

interface FtsSearchResult {
  entryId: string
  collectionId: string
  title: string
  snippet: string
  score: number
}

// R41 PE-8 (MAIN parity): per-locale indexing. The forks previously wrote
// ONE 'en' row mixing every locale's text (whole-data extraction), so a
// French-only term matched English searches and private-draft-locale text
// leaked across locales. Helpers below mirror MAIN search/fts.service.ts.
const FTS_INDEX_MAX_CHARS = 16_384
const FTS_TITLE_MAX_CHARS = 512
const TEXTISH_FIELD_TYPES = new Set(['text', 'richtext', 'markdown'])
const TITLEISH_FIELD_NAMES = new Set(['title', 'name', 'heading', 'headline', 'subject'])
const FALLBACK_FIELD_NAMES = ['title', 'name', 'heading', 'subject', 'body', 'content', 'text', 'description']

export function resolveSearchableFieldNames(
  collection: Pick<CollectionRow, 'fields' | 'searchFields'>,
  data?: Record<string, unknown>
): string[] {
  const declared = Array.isArray(collection.fields) ? collection.fields : []
  const declaredNames = declared
    .map((def) => (def as { name?: unknown })?.name)
    .filter((name): name is string => typeof name === 'string')

  if (Array.isArray(collection.searchFields) && collection.searchFields.length > 0) {
    return declaredNames.length > 0
      ? collection.searchFields.filter((name) => declaredNames.includes(name))
      : [...collection.searchFields]
  }

  if (declaredNames.length > 0) {
    return declared
      .filter((def) => {
        const name = (def as { name?: unknown })?.name
        const type = (def as { type?: unknown })?.type
        return (
          (typeof type === 'string' && TEXTISH_FIELD_TYPES.has(type)) ||
          (typeof name === 'string' && TITLEISH_FIELD_NAMES.has(name.toLowerCase()))
        )
      })
      .map((def) => (def as { name: string }).name)
  }

  if (data) {
    return FALLBACK_FIELD_NAMES.filter((name) => name in data)
  }
  return [...FALLBACK_FIELD_NAMES]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const LOCALE_KEY_REGEX = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/

function pickLocalizedValue(
  value: unknown,
  locale: string,
  defaultLocale: string
): unknown {
  if (!isPlainObject(value)) return value
  if ('type' in value || 'content' in value || 'text' in value) return value
  const keys = Object.keys(value)
  if (keys.length === 0 || !keys.every((key) => LOCALE_KEY_REGEX.test(key))) return value
  if (locale in value) return value[locale]
  if (defaultLocale in value) return value[defaultLocale]
  return undefined
}

export function extractSearchableText(
  collection: Pick<CollectionRow, 'fields' | 'searchFields' | 'defaultLocale'>,
  data: Record<string, unknown>,
  locale: string
): { title: string; body: string } {
  const defaultLocale = collection.defaultLocale?.trim() || 'en'
  const fieldNames = resolveSearchableFieldNames(collection, data)
  let remaining = FTS_INDEX_MAX_CHARS
  const titleParts: string[] = []
  const bodyParts: string[] = []
  for (const name of fieldNames) {
    if (remaining <= 0) break
    if (!(name in data)) continue
    const picked = pickLocalizedValue(data[name], locale, defaultLocale)
    if (picked === undefined) continue
    const text = extractTextFromContent(picked, remaining)
    if (!text) continue
    remaining -= text.length
    bodyParts.push(text)
    if (TITLEISH_FIELD_NAMES.has(name.toLowerCase())) titleParts.push(text)
  }
  return {
    title: titleParts.join(' ').slice(0, FTS_TITLE_MAX_CHARS),
    body: bodyParts.join(' '),
  }
}

export function indexedLocalesFor(
  collection: Pick<CollectionRow, 'defaultLocale' | 'supportedLocales'>
): string[] {
  const locales = [
    collection.defaultLocale?.trim() || 'en',
    ...(Array.isArray(collection.supportedLocales) ? collection.supportedLocales : []),
  ].filter((locale): locale is string => typeof locale === 'string' && locale.length > 0)
  return [...new Set(locales)]
}

export const ftsService = {
  async ensureFtsTable(db: Database): Promise<boolean> {
    try {
      await db.run(sql`
        CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
          entry_id UNINDEXED,
          tenant_id UNINDEXED,
          collection_id UNINDEXED,
          locale UNINDEXED,
          title,
          body,
          tokenize='porter unicode61 remove_diacritics 2'
        );
      `)
      return true
    } catch (err) {
      logger.warn('fts5_init_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  async syncPublishedEntry(
    db: Database,
    entry: {
      id: string
      tenantId?: string | null
      collectionId: string
      data?: unknown
      slug?: string | null
    },
    locale = 'en'
  ): Promise<boolean> {
    return enqueueFtsEntryOp(`${entry.tenantId ?? 'global'}:${entry.id}`, () =>
      this.syncPublishedEntryUnlocked(db, entry, locale)
    )
  },

  async syncPublishedEntryUnlocked(
    db: Database,
    entry: {
      id: string
      tenantId?: string | null
      collectionId: string
      data?: unknown
      slug?: string | null
    },
    locale = 'en'
  ): Promise<boolean> {
    try {
      await this.ensureFtsTable(db)
      const tenantScope = entry.tenantId ?? 'global'
      const entryData = (entry.data ?? {}) as Record<string, unknown>

      await this.removeEntryUnlocked(db, entry.id, tenantScope)

      // R41 PE-8: one row per collection locale with per-locale picked
      // text (MAIN parity). The `locale` parameter is retained for
      // signature compatibility; indexing now always covers every locale.
      const collection = await collectionsRepository
        .findById(db, entry.collectionId, tenantScope)
        .catch(() => undefined)
      if (collection) {
        let wrote = false
        for (const rowLocale of indexedLocalesFor(collection)) {
          const { title, body } = extractSearchableText(collection, entryData, rowLocale)
          if (!title && !body) continue
          await db.run(sql`
            INSERT INTO entries_fts(entry_id, tenant_id, collection_id, locale, title, body)
            VALUES (${entry.id}, ${tenantScope}, ${entry.collectionId}, ${rowLocale}, ${title}, ${body})
          `)
          wrote = true
        }
        return wrote
      }

      // Legacy fallback when collection metadata is unavailable (stub
      // drivers): single-locale whole-data extraction as before.
      const title = resolveFtsTitle(entryData, entry.slug || entry.id)
      // R28 P3 (A57, MAIN parity): cap indexed body (was unbounded).
      const body = extractTextFromContent(entryData, 16384)
      await db.run(sql`
        INSERT INTO entries_fts(entry_id, tenant_id, collection_id, locale, title, body)
        VALUES (${entry.id}, ${tenantScope}, ${entry.collectionId}, ${locale}, ${title}, ${body})
      `)
      return true
    } catch (err) {
      logger.warn('fts5_sync_failed', {
        entryId: entry.id,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  async removeEntry(db: Database, entryId: string, tenantId?: string): Promise<boolean> {
    return enqueueFtsEntryOp(`${tenantId ?? 'global'}:${entryId}`, () =>
      this.removeEntryUnlocked(db, entryId, tenantId)
    )
  },

  async removeEntryUnlocked(db: Database, entryId: string, tenantId?: string): Promise<boolean> {
    try {
      const tenantScope = tenantId ?? 'global'
      await db.run(sql`
        DELETE FROM entries_fts WHERE entry_id = ${entryId} AND tenant_id = ${tenantScope}
      `)
      return true
    } catch {
      return false
    }
  },

  async search(
    db: Database,
    query: string,
    tenantId?: string,
    limit = 20,
    collectionId?: string,
    offset = 0,
    // R41 PE-8: restrict to one indexed locale row when the caller knows
    // the request locale (MAIN parity); omitted keeps cross-locale rows
    // (callers dedupe by entryId).
    locale?: string
  ): Promise<FtsSearchResult[]> {
    const matchQuery = buildFtsMatchQuery(query)
    if (!matchQuery) return []
    // R41 PE-118: bound caller-supplied pagination (internal sweeps page
    // in 1000-row batches; anything beyond is a caller bug/abuse).
    const safeLimit = Math.min(Math.max(Math.floor(limit) || 20, 1), 1000)
    const safeOffset = Math.min(Math.max(0, Math.floor(offset) || 0), 10_000) // R42 PE-178

    const tenantScope = tenantId ?? 'global'
    const nowIso = new Date().toISOString()
    try {
      // Migration 0036 or the first indexing write creates the table. Searches stay read-only.

      const rows = (await db.all(sql`
        SELECT
          entry_id,
          collection_id,
          title,
          snippet(entries_fts, 5, '<b>', '</b>', '...', 15) as snippet,
          bm25(entries_fts) as rank
        FROM entries_fts
        WHERE entries_fts MATCH ${matchQuery} AND tenant_id = ${tenantScope} ${collectionId ? sql`AND collection_id = ${collectionId}` : sql``} ${locale ? sql`AND locale = ${locale}` : sql``}
        AND EXISTS (SELECT 1 FROM entries e INNER JOIN collections c ON c.id = e."collectionId"
          WHERE e.id = entries_fts.entry_id
            AND c."tenantId" = ${tenantScope}
            AND (e.status = 'published' OR (e.status = 'scheduled' AND e.publish_at IS NOT NULL))
            AND (e.publish_at IS NULL OR e.publish_at <= ${nowIso})
            AND (e.unpublish_at IS NULL OR e.unpublish_at > ${nowIso}))
        ORDER BY rank, entry_id
        LIMIT ${safeLimit} OFFSET ${safeOffset}
      `)) as unknown as Array<{
        entry_id: string
        collection_id: string
        title: string
        snippet: string
        rank: number
      }>

      return rows.map((r) => ({
        entryId: r.entry_id,
        collectionId: r.collection_id,
        title: r.title,
        snippet: r.snippet,
        score: Number((1 / (1 + Math.abs(r.rank))).toFixed(4)),
      }))
    } catch (err) {
      logger.warn('fts5_search_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return []
    }
  },

  // R33 P2 (#20): exact MATCH+EXISTS count for paged search totals.
  async countSearch(
    db: Database,
    query: string,
    tenantId?: string,
    collectionId?: string,
    locale?: string
  ): Promise<number | null> {
    const matchQuery = buildFtsMatchQuery(query)
    if (!matchQuery) return 0
    const tenantScope = tenantId ?? 'global'
    const nowIso = new Date().toISOString()
    try {
      const rows = (await db.all(sql`
        SELECT COUNT(DISTINCT entry_id) as n
        FROM entries_fts
        WHERE entries_fts MATCH ${matchQuery} AND tenant_id = ${tenantScope} ${collectionId ? sql`AND collection_id = ${collectionId}` : sql``} ${locale ? sql`AND locale = ${locale}` : sql``}
        AND EXISTS (SELECT 1 FROM entries e INNER JOIN collections c ON c.id = e."collectionId"
          WHERE e.id = entries_fts.entry_id
            AND c."tenantId" = ${tenantScope}
            AND (e.status = 'published' OR (e.status = 'scheduled' AND e.publish_at IS NOT NULL))
            AND (e.publish_at IS NULL OR e.publish_at <= ${nowIso})
            AND (e.unpublish_at IS NULL OR e.unpublish_at > ${nowIso}))
      `)) as unknown as Array<{ n: number }>
      return Number(rows[0]?.n ?? 0)
    } catch (err) {
      logger.warn('fts5_count_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
  },
}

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

const FTS_SWEEP_CURSOR_KEY = 'cron-sweep:fts-reindex'

/**
 * R41 PE-100 (MAIN parity): cron FTS backfill sweep. The forks previously
 * registered only the RAG sweep, so entries that predated the index or
 * missed a publish hook stayed invisible to search until republish.
 * Pages published entries ascending behind a KV cursor (PE-77 pattern)
 * and re-syncs via the same single-locale writer the hooks use.
 */
export async function sweepFtsReindex(
  db: Database,
  env: Env | undefined,
  limit = 25
): Promise<{ attempted: number; synced: number }> {
  const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25))
  const cursor = await readSweepCursor(env, FTS_SWEEP_CURSOR_KEY)
  const targets = await entriesRepository.findPublishedForSweep(db, cursor, boundedLimit)
  let synced = 0
  let firstFailureIndex: number | undefined
  for (const [idx, target] of targets.entries()) {
    if (
      await ftsService.syncPublishedEntry(db, {
        id: target.id,
        tenantId: target.tenantId,
        collectionId: target.collectionId,
        data: target.data,
        slug: target.slug,
      })
    ) {
      synced++
    } else if (firstFailureIndex === undefined) {
      firstFailureIndex = idx
    }
  }
  await advanceSweepCursor(env, FTS_SWEEP_CURSOR_KEY, targets, boundedLimit, firstFailureIndex)
  logger.info('fts_reindex_sweep_done', { attempted: targets.length, synced })
  return { attempted: targets.length, synced }
}
