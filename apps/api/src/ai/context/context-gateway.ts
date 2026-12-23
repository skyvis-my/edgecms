import { sql } from 'drizzle-orm'
import { ftsService } from '@/search/fts.service'
import { assetsRepository } from '@/assets/assets.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entries } from '@/database/schema'
import { entriesRepository } from '@/entries/entries.repository'
import { aiImportsRepository } from '../imports.repository'

export type ContextToolName =
  | 'cms.getCollectionSchema'
  | 'cms.searchEntries'
  | 'cms.getEntry'
  | 'cms.searchAssets'
  | 'rag.search'

export type ContextCitation = {
  id: string
  sourceType: 'collection' | 'entry' | 'asset' | 'source'
  sourceId: string
  label: string
  fieldPath?: string
  snippet?: string
  score?: number
}

export type ContextToolCall = {
  tenantId: string
  batchId?: string
  suggestionSetId?: string
  tool: ContextToolName
  input: Record<string, unknown>
  limits: { maxResults: number; timeoutMs: number }
}

const TOOL_ALLOWLIST = new Set<ContextToolName>([
  'cms.getCollectionSchema',
  'cms.searchEntries',
  'cms.getEntry',
  'cms.searchAssets',
  'rag.search',
])

function cap(maxResults: number): number {
  return Math.max(1, Math.min(maxResults, 20))
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function snippet(value: unknown): string {
  return textValue(value).replace(/\s+/g, ' ').slice(0, 240)
}

async function sha256(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function buildCitation(
  sourceType: 'collection' | 'entry' | 'asset',
  sourceId: string,
  label: string,
  snippetText: string,
  score: number,
): ContextCitation {
  return {
    id: `${sourceType}:${sourceId}`,
    sourceType,
    sourceId,
    label,
    snippet: snippetText,
    score,
  }
}

async function schemaCitations(db: Database, call: ContextToolCall): Promise<ContextCitation[]> {
  const slug = String(call.input.collectionSlug ?? '')
  if (!slug) return []
  const collection = await collectionsRepository.findBySlug(db, slug, call.tenantId)
  return collection
    ? [buildCitation('collection', collection.id, collection.name, snippet(collection.fields), 1)]
    : []
}

async function entryCitations(db: Database, call: ContextToolCall): Promise<ContextCitation[]> {
  const entryId = String(call.input.entryId ?? '')
  if (!entryId) return []
  const entry = await entriesRepository.findById(db, entryId, call.tenantId)
  return entry ? [buildCitation('entry', entry.id, entry.slug, snippet(entry.data), 1)] : []
}

async function entrySearchCitations(
  db: Database,
  call: ContextToolCall,
  limit: number,
): Promise<ContextCitation[]> {
  const query = String(call.input.query ?? '').trim()
  const collectionId = call.input.collectionId ? String(call.input.collectionId) : undefined
  if (query && query.length < 2) return []

  if (query) {
    const hits = await ftsService.search(db, query, call.tenantId, limit)
    if (hits.length > 0) {
      const byId = new Map(
        (await entriesRepository.findByIds(db, hits.map((h) => h.entryId), call.tenantId)).map(
          (e) => [e.id, e]
        )
      )
      // R41 PE-8: per-locale FTS rows can repeat an entry across
      // locales — dedupe citations by entry id (best rank first).
      const seenCitationIds = new Set<string>()
      return hits
        .flatMap((h) => {
          if (seenCitationIds.has(h.entryId)) return []
          seenCitationIds.add(h.entryId)
          const entry = byId.get(h.entryId)
          return entry && (!collectionId || entry.collectionId === collectionId) ? [entry] : []
        })
        .slice(0, limit)
        .map((entry) => buildCitation('entry', entry.id, entry.slug, snippet(entry.data), 0.7))
    }
  }

  const rows = await entriesRepository.findAll(db, {
    tenantId: call.tenantId,
    collectionId,
    perPage: limit,
    skipCount: true,
    // R28 P3 (A80): ESCAPE clause so the backslash-escaped %/_ are literal.
    extraConditions: query
      ? [sql`${entries.data} LIKE ${`%${query.replace(/[%_\\]/g, '\\$&')}%`} ESCAPE '\\'`]
      : [],
  })
  return rows.rows
    .slice(0, limit)
    .map((entry) =>
      buildCitation('entry', entry.id, entry.slug, snippet(entry.data), query ? 0.7 : 0.4),
    )
}

async function assetCitations(
  db: Database,
  call: ContextToolCall,
  limit: number,
): Promise<ContextCitation[]> {
  const query = String(call.input.query ?? '').trim()
  const assets = query
    ? await assetsRepository.searchByTerm(db, {
        term: query,
        limit,
        tenantId: call.tenantId,
      })
    : []
  return assets
    .slice(0, limit)
    .map((asset) => buildCitation('asset', asset.id, asset.filename, asset.mimeType, 0.6))
}

async function collectCitations(
  db: Database,
  call: ContextToolCall,
  limit: number,
): Promise<ContextCitation[]> {
  switch (call.tool) {
    case 'cms.getCollectionSchema':
      return await schemaCitations(db, call)
    case 'cms.getEntry':
      return await entryCitations(db, call)
    case 'cms.searchEntries':
    case 'rag.search':
      return await entrySearchCitations(db, call, limit)
    case 'cms.searchAssets':
      return await assetCitations(db, call, limit)
  }
}

async function auditInvocation(
  db: Database,
  call: ContextToolCall,
  status: 'success' | 'failed' | 'timeout',
  resultCount: number,
  started: number,
): Promise<void> {
  await aiImportsRepository.insertToolInvocation(db, {
    id: crypto.randomUUID(),
    tenantId: call.tenantId,
    batchId: call.batchId,
    suggestionSetId: call.suggestionSetId,
    toolName: call.tool,
    inputJson: call.input,
    inputHash: await sha256(JSON.stringify(call.input)),
    resultCount,
    status,
    durationMs: Date.now() - started,
    createdAt: new Date().toISOString(),
  })
}

export async function runContextTool(db: Database, call: ContextToolCall): Promise<ContextCitation[]> {
  if (!TOOL_ALLOWLIST.has(call.tool)) {
    throw new Error(`Context tool is not allowed: ${call.tool}`)
  }

  const started = Date.now()
  const limit = cap(call.limits.maxResults)
  let status: 'success' | 'failed' | 'timeout' = 'success'
  let citations: ContextCitation[] = []

  try {
    if (call.limits.timeoutMs <= 0) {
      status = 'timeout'
      return []
    }

    citations = await collectCitations(db, call, limit)
    return citations.slice(0, limit)
  } catch (err) {
    status = 'failed'
    throw err
  } finally {
    await auditInvocation(db, call, status, citations.length, started)
  }
}
