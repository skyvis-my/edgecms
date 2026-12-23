import type { CommandContext } from '@/commands/engine'
import type { WaitUntilContext } from '@/commands/deferred-work'
import { executeCommand } from '@/commands/engine'
import { collectionsRepository } from '@/collections/collections.repository'
import type { CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import { assetsRepository } from '@/assets/assets.repository'
import { aiImportSources } from '@/database/schema/ai-imports.schema'
import { and, asc, count, eq, isNull, lte, sql } from 'drizzle-orm'
import { logger } from '@/observability/logger'
import type { Env } from '@/env'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { deriveIdempotencyKey } from '@/shared/utils/idempotency-key'
import { computeCommandsHash, createPreviewReceipt, markPreviewReceiptConsumed } from './preview-receipt.service'
import { runContextTool, type ContextCitation } from './context/context-gateway'
import { aiImportsRepository, type AiImportBatch, type AiSuggestion } from './imports.repository'
import {
  stageWordPressImportCommands,
  type StageWordPressResult,
} from './wordpress-wxr-parser'

export const MAX_PURGE_ATTEMPTS = 5
/**
 * Statement-ceiling cap for one dry-run/apply pass (MAIN parity). Each
 * command execution costs ~18 D1 statements (measured); D1's ~950-statement
 * per-invocation ceiling binds at ~52 commands, and the 1000-subrequest
 * budget at ~64. 48 keeps margin under both. Above the cap the request is
 * refused with the overflow named, never truncated.
 */
export const MAX_APPLIED_SUGGESTIONS = 48
/**
 * Hard ceiling on sources per batch (MAIN parity). `listSources` reads the
 * newest 100 rows in one window, so a batch larger than the read window
 * could only ever be analyzed as a silent subset; capping inbound writes
 * at the same number makes the window provably complete.
 */
export const MAX_SOURCES_PER_BATCH = 100

async function collectAcceptedSuggestions(
  db: Database,
  suggestionSetId: string,
  tenantId?: string
): Promise<AiSuggestion[]> {
  const rows: AiSuggestion[] = []
  const seen = new Set<string>()
  for (let page = 1; ; page += 1) {
    const window = await aiImportsRepository.listSuggestions(db, suggestionSetId, tenantId, {
      perPage: 100,
      page,
      status: 'accepted',
    })
    if (window.total > MAX_APPLIED_SUGGESTIONS) {
      throw new Error(
        `AI import review supports at most ${MAX_APPLIED_SUGGESTIONS} accepted suggestions per set (${window.total} accepted, ${window.total - MAX_APPLIED_SUGGESTIONS} over the cap); accept fewer suggestions or split the import across batches before the dry-run`
      )
    }
    let fresh = 0
    for (const row of window.rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      rows.push(row)
      fresh += 1
    }
    if (rows.length >= window.total || window.rows.length === 0) return rows
    if (fresh === 0) {
      throw new Error(
        `AI import review could not page past ${rows.length} of ${window.total} accepted suggestions`
      )
    }
  }
}

export const PURGE_RETRY_AFTER_MS = 24 * 60 * 60 * 1000

export type PurgeExpiredSourcesResult = {
  purged: number
  failed: number
  /** True when the read was capped, i.e. more expired rows are owed work. */
  remaining: boolean
  /**
   * Rows still expired and unpurged whose attempt budget is spent (they are excluded
   * from the window and only re-probed after PURGE_RETRY_AFTER_MS). This is the
   * wedge signal: purged==0 && failed==0 && remaining==false with wedged>0 means the
   * sweep is NOT draining. -1 means the wedge count itself was unreadable.
   */
  wedged: number
  /** True when the sweep could not observe its own input/output (failed read or failed count). */
  inconclusive: boolean
}

const TEXT_LIMIT = 100_000
const FILE_LIMIT = 5_000_000
const KEY_NAME_LIMIT = 96

/**
 * R18 P2-21 (MAIN parity): the client filename is untrusted key material.
 * A name like `../../tenant-b/x.jpg` appended verbatim to
 * `<tenant>/ai-imports/<batch>/<source>/` writes the object outside the
 * prefix the GC and retention sweep key-match on. Take the basename
 * (both `/` and `\`), map everything outside `[A-Za-z0-9._-]` to `-`,
 * and fall back to the caller's unique id when nothing usable remains.
 */
export function sanitizeKeyComponent(name: string, fallback: string): string {
  const basename = name.split(/[/\\]/).pop() ?? ''
  const cleaned = basename.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, KEY_NAME_LIMIT)
  if (!cleaned || /^\.+$/.test(cleaned)) return fallback
  return cleaned
}
const RETENTION_DAYS = 30
const TEXT_CONTENT_TYPES = new Set([
  'text/plain',
  'text/csv',
  'application/json',
  'text/markdown',
  'application/octet-stream',
])

type FieldDefinition = {
  name: string
  type: string
  required: boolean
  localizable: boolean
}

type CreateImportBatchInput = {
  intent: string
  targetCollectionSlug?: string
  targetEntryId?: string
  sourceLocale?: string
  targetLocales?: string[]
}

type AddImportSourceInput =
  | { kind: 'text'; text: string }
  | { kind: 'file'; file: File }
  | { kind: 'asset'; existingAssetId: string }

type ImportBatchDetail = {
  batch: AiImportBatch
  sources: Awaited<ReturnType<typeof aiImportsRepository.listSources>>
  suggestionSet: Awaited<ReturnType<typeof aiImportsRepository.latestSuggestionSet>>
  suggestions: Awaited<ReturnType<typeof aiImportsRepository.listSuggestions>>
  localeMatrix: { sourceLocale: string; targetLocales: string[] }
  warnings: string[]
}

function tenantScope(tenantId?: string): string {
  return tenantId ?? 'global'
}

function nowIso(): string {
  return new Date().toISOString()
}

function expiresAt(): string {
  return new Date(Date.now() + RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

function assertLocale(locale: string | undefined): void {
  if (locale && !/^[a-z]{2}(-[A-Z]{2})?$/.test(locale)) {
    throw new Error(`Unsupported locale code: ${locale}`)
  }
}

async function sha256(input: string | ArrayBuffer): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function normalizeText(input: string): string {
  return input.replace(/\s+/g, ' ').trim().slice(0, TEXT_LIMIT)
}

function firstTextField(collection: CollectionRow): FieldDefinition | undefined {
  return collection.fields.find((field) =>
    ['text', 'textarea', 'richtext', 'markdown', 'string'].includes(field.type)
  )
}

function validateField(collection: CollectionRow, fieldPath: string | null): FieldDefinition | undefined {
  if (!fieldPath) return undefined
  return collection.fields.find((field) => field.name === fieldPath)
}

function makeSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
  return slug || `ai-import-${Date.now()}`
}

function parseRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function suggestionValue(suggestion: AiSuggestion): unknown {
  return suggestion.editedValueJson ?? suggestion.suggestedValueJson
}

export function buildCommandPayloads(suggestions: AiSuggestion[]): CommandEnvelope[] {
  return suggestions
    .filter((suggestion) => suggestion.status === 'accepted')
    .flatMap((suggestion): CommandEnvelope[] => {
      if (suggestion.operation === 'create_entry' && suggestion.targetCollectionId) {
        const data = parseRecord(suggestionValue(suggestion))
        return [
          {
            type: 'createEntry',
            payload: {
              collectionId: suggestion.targetCollectionId,
              slug: makeSlug(String(data.title ?? data.name ?? suggestion.fieldPath ?? 'ai-import')),
              status: 'draft',
              data,
            },
            actor: { userId: 'system', source: 'ai' },
            dryRun: true,
            timestamp: nowIso(),
          },
        ]
      }

      if (
        suggestion.operation === 'update_entry' &&
        suggestion.targetEntryId &&
        suggestion.fieldPath
      ) {
        return [
          {
            type: 'updateEntry',
            payload: {
              entryId: suggestion.targetEntryId,
              data: { [suggestion.fieldPath]: suggestionValue(suggestion) },
            },
            actor: { userId: 'system', source: 'ai' },
            dryRun: true,
            timestamp: nowIso(),
          },
        ]
      }

      return []
    })
}

export const aiImportService = {
  async createBatch(
    db: Database,
    input: CreateImportBatchInput,
    userId: string,
    tenantId?: string
  ): Promise<AiImportBatch> {
    const intent = input.intent.trim()
    if (!intent) throw new Error('Intent is required')
    assertLocale(input.sourceLocale)
    for (const locale of input.targetLocales ?? []) assertLocale(locale)

    if (input.targetCollectionSlug) {
      const collection = await collectionsRepository.findBySlug(db, input.targetCollectionSlug, tenantId)
      if (!collection) throw new Error('Target collection was not found')
    }
    if (input.targetEntryId) {
      const entry = await entriesRepository.findById(db, input.targetEntryId, tenantId)
      if (!entry) throw new Error('Target entry was not found')
    }

    const timestamp = nowIso()
    return aiImportsRepository.createBatch(db, {
      id: crypto.randomUUID(),
      tenantId,
      createdByUserId: userId,
      status: 'draft',
      intent,
      targetCollectionSlug: input.targetCollectionSlug,
      targetEntryId: input.targetEntryId,
      sourceLocale: input.sourceLocale ?? 'en',
      targetLocalesJson: input.targetLocales ?? [],
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  },

// fallow-ignore-next-line complexity
  async addSource(
    db: Database,
    env: Env,
    batchId: string,
    input: AddImportSourceInput,
    tenantId?: string
  ) {
    const batch = await aiImportsRepository.findBatch(db, batchId, tenantId)
    if (!batch) throw new Error('Import batch was not found')
    // Inbound bound (MAIN parity): without it a caller could queue an
    // unbounded number of source rows that `analyze` can never read back
    // (newest 100 only) — a permanent invisible write amplification.
    if ((batch.sourceCount ?? 0) >= MAX_SOURCES_PER_BATCH) {
      throw new Error(
        `Import batch supports at most ${MAX_SOURCES_PER_BATCH} sources (${batch.sourceCount} already added)`
      )
    }

    const timestamp = nowIso()
    if (input.kind === 'text') {
      const rawBytes = new TextEncoder().encode(input.text).byteLength
      // R18 P2-22 (MAIN parity): byte-accurate bound BEFORE `normalizeText`
      // — `length` under-reports UTF-8 and the whole-buffer normalize must
      // not run on an attacker-sized string only to reject it after.
      if (rawBytes > TEXT_LIMIT) throw new Error('Source text is too large')
      const text = normalizeText(input.text)
      if (!text) throw new Error('Source text is required')
      return aiImportsRepository.createSource(db, {
        id: crypto.randomUUID(),
        batchId,
        tenantId,
        kind: 'text',
        contentType: 'text/plain',
        sizeBytes: rawBytes,
        extractionStatus: 'ready',
        extractedText: text,
        hash: await sha256(text),
        expiresAt: expiresAt(),
        createdAt: timestamp,
      })
    }

    if (input.kind === 'asset') {
      const existingAssetId = input.existingAssetId?.trim()
      if (!existingAssetId) throw new Error('Existing asset id is required')
      // Tenant-scoped existence check (MAIN c1 item 5 parity): the id is echoed
      // back through batch detail, so an unvalidated write would turn the batch
      // detail into a cross-tenant asset-existence oracle.
      const asset = await assetsRepository.findById(db, existingAssetId, tenantScope(tenantId))
      if (!asset) throw new Error('Existing asset was not found in this tenant')
      return aiImportsRepository.createSource(db, {
        id: crypto.randomUUID(),
        batchId,
        tenantId,
        kind: 'asset',
        existingAssetId,
        extractionStatus: 'ready',
        mediaSummaryJson: { existingAssetId },
        expiresAt: expiresAt(),
        createdAt: timestamp,
      })
    }

    const file = input.file
    if (file.size > FILE_LIMIT) throw new Error('File is too large')
    const rawContentType = file.type || 'application/octet-stream'
    const contentType = rawContentType.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream'
    if (!TEXT_CONTENT_TYPES.has(contentType) && !contentType.startsWith('image/')) {
      throw new Error('File type is not supported')
    }

    const bytes = await file.arrayBuffer()
    const sourceId = crypto.randomUUID()
    // R18 P2-21 (MAIN parity): one sanitized component, never the raw
    // client string — separators would escape the ai-imports prefix.
    const r2ObjectKey = `${tenantScope(tenantId)}/ai-imports/${batchId}/${sourceId}/${sanitizeKeyComponent(file.name, sourceId)}`
    await env.MEDIA.put(r2ObjectKey, bytes, {
      httpMetadata: { contentType },
      customMetadata: { tenantId: tenantScope(tenantId), batchId },
    })

    const isText = TEXT_CONTENT_TYPES.has(contentType)
    const extractedText = isText ? normalizeText(new TextDecoder().decode(bytes)) : undefined
    try {
      return await aiImportsRepository.createSource(db, {
        id: sourceId,
        batchId,
        tenantId,
        kind: 'file',
        filename: file.name,
        contentType,
        sizeBytes: file.size,
        r2ObjectKey,
        extractionStatus: isText ? 'ready' : 'unsupported',
        extractedText,
        mediaSummaryJson: isText ? undefined : { filename: file.name, contentType, sizeBytes: file.size },
        hash: await sha256(bytes),
        expiresAt: expiresAt(),
        createdAt: timestamp,
      })
    } catch (err) {
      await env.MEDIA.delete(r2ObjectKey).catch(() => undefined)
      throw err
    }
  },

// fallow-ignore-next-line complexity
  async purgeExpiredSources(
    db: Database,
    env: Env | undefined,
    opts: { tenantId?: string; now?: number; limit?: number } = {}
  ): Promise<PurgeExpiredSourcesResult> {
    const empty: PurgeExpiredSourcesResult = {
      purged: 0,
      failed: 0,
      remaining: false,
      wedged: 0,
      inconclusive: false,
    }
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') {
      return { ...empty, inconclusive: true }
    }

    const nowMs = opts.now ?? Date.now()
    const nowIso = new Date(nowMs).toISOString()
    const retryOpenIso = new Date(nowMs - PURGE_RETRY_AFTER_MS).toISOString()
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50) || 50))
    // Tenant scope: `!== undefined`, so '' is a filter that matches nothing rather
    // than an accidental all-tenant sweep (falsy-means-unbounded class).
    const tenantCond = opts.tenantId !== undefined ? [eq(aiImportSources.tenantId, opts.tenantId)] : []
    const attemptsExpr = sql`(COALESCE(json_extract(${aiImportSources.purgeAuditJson}, '$.purgeAttempts'), 0))`
    const lastAttemptExpr = sql`(json_extract(${aiImportSources.purgeAuditJson}, '$.lastAttemptAt'))`
    const retryOpen = sql`(
      ${attemptsExpr} < ${MAX_PURGE_ATTEMPTS}
      OR ${lastAttemptExpr} IS NULL
      OR ${lastAttemptExpr} <= ${retryOpenIso}
    )`
    const wedgedCond = sql`(
      ${attemptsExpr} >= ${MAX_PURGE_ATTEMPTS}
      AND (${lastAttemptExpr} IS NULL OR ${lastAttemptExpr} > ${retryOpenIso})
    )`

    /**
     * Record one failed purge attempt on the row itself (best effort: if the marker
     * write also fails the row keeps its old count and simply retries next cycle).
     */
    const markAttempt = async (
      source: {
        id: string
        batchId: string
        tenantId: string
        kind: string
        expiresAt: string
        purgeAttempts: number
      },
      stage: 'media_binding_missing' | 'media_delete' | 'stamp_update',
      error: string
    ): Promise<void> => {
      try {
        await db
          .update(aiImportSources)
          .set({
            purgeAuditJson: {
              reason: 'purge_attempt_failed',
              sourceId: source.id,
              batchId: source.batchId,
              tenantId: source.tenantId,
              kind: source.kind,
              expiresAt: source.expiresAt,
              purgeAttempts: source.purgeAttempts + 1,
              lastAttemptAt: nowIso,
              lastFailureStage: stage,
              lastError: error.slice(0, 300),
            },
          })
          .where(eq(aiImportSources.id, source.id))
      } catch (err) {
        logger.warn('ai_import_purge_marker_failed', {
          sourceId: source.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    const priorAttempts = (audit: unknown): number => {
      const raw =
        typeof audit === 'object' && audit !== null
          ? (audit as Record<string, unknown>).purgeAttempts
          : typeof audit === 'string'
            ? (JSON.parse(audit) as Record<string, unknown>).purgeAttempts
            : 0
      const n = Number(raw ?? 0)
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    }

    let candidates: Array<typeof aiImportSources.$inferSelect>
    try {
      const chain = db
        .select()
        .from(aiImportSources)
        .where(
          and(
            isNull(aiImportSources.purgedAt),
            lte(aiImportSources.expiresAt, nowIso),
            retryOpen,
            ...tenantCond
          )
        )
        // Rows that already burned an attempt sink behind fresh ones, so one failing
        // row cannot starve the rest of the expired set while it is inside its budget.
        .orderBy(sql`(${attemptsExpr} > 0) ASC`, asc(aiImportSources.expiresAt)) as unknown as {
        limit?: (n: number) => PromiseLike<Array<typeof aiImportSources.$inferSelect>>
      } & PromiseLike<Array<typeof aiImportSources.$inferSelect>>
      candidates =
        typeof chain?.limit === 'function'
          ? await chain.limit(limit)
          : ((await chain) as Array<typeof aiImportSources.$inferSelect>)
    } catch (err) {
      logger.warn('ai_import_purge_read_failed', {
        tenantId: opts.tenantId ?? 'all',
        error: err instanceof Error ? err.message : String(err),
      })
      // A sweep that could not read its candidates is inconclusive, not "clean":
      // reporting zeros here is what made wedged/failing states look healthy.
      return { ...empty, inconclusive: true }
    }

    let purged = 0
    let failed = 0
    for (const source of candidates) {
      const objectKey = source.r2ObjectKey?.trim()
      const tracked = {
        id: source.id,
        batchId: source.batchId,
        tenantId: source.tenantId,
        kind: source.kind,
        expiresAt: source.expiresAt,
        purgeAttempts: priorAttempts(source.purgeAuditJson),
      }
      if (objectKey) {
        const media = env?.MEDIA
        if (!media || typeof media.delete !== 'function') {
          failed++
          await markAttempt(tracked, 'media_binding_missing', 'MEDIA binding unavailable')
          continue
        }
        try {
          await media.delete(objectKey)
        } catch (err) {
          logger.warn('ai_import_purge_object_failed', {
            sourceId: source.id,
            tenantId: source.tenantId,
            purgeAttempt: tracked.purgeAttempts + 1,
            error: err instanceof Error ? err.message : String(err),
          })
          failed++
          await markAttempt(
            tracked,
            'media_delete',
            err instanceof Error ? err.message : String(err)
          )
          continue
        }
      }

      try {
        await db
          .update(aiImportSources)
          .set({
            purgedAt: nowIso,
            purgeAuditJson: {
              reason: 'retention_window_elapsed',
              retentionDays: RETENTION_DAYS,
              sourceId: source.id,
              batchId: source.batchId,
              tenantId: source.tenantId,
              kind: source.kind,
              expiresAt: source.expiresAt,
              r2ObjectKey: objectKey ?? null,
              r2KeyDeleted: Boolean(objectKey),
              contentCleared: source.extractedText != null,
              sizeBytes: source.sizeBytes ?? null,
            },
            // The retained payload itself: for kind 'text' there is no R2
            // object, so this column IS the thing the promise covers.
            extractedText: null,
          })
          .where(eq(aiImportSources.id, source.id))
        purged++
      } catch (err) {
        logger.warn('ai_import_purge_stamp_failed', {
          sourceId: source.id,
          purgeAttempt: tracked.purgeAttempts + 1,
          error: err instanceof Error ? err.message : String(err),
        })
        failed++
        await markAttempt(tracked, 'stamp_update', err instanceof Error ? err.message : String(err))
      }
    }

    // Wedge census: rows still expired + unpurged but excluded from this window
    // because their attempt budget is spent. One COUNT statement, bounded fan-out.
    let wedged = 0
    try {
      const [row] = await db
        .select({ n: count() })
        .from(aiImportSources)
        .where(
          and(
            isNull(aiImportSources.purgedAt),
            lte(aiImportSources.expiresAt, nowIso),
            wedgedCond,
            ...tenantCond
          )
        )
      wedged = Number(row?.n ?? 0)
    } catch (err) {
      wedged = -1
      logger.warn('ai_import_purge_wedge_count_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
    if (wedged !== 0) {
      // Retention debt an operator can actually act on: worker logs / logpush filter on
      // this event; per-row context lives in ai_import_sources.purge_audit_json
      // (reason='purge_attempt_failed', lastFailureStage, lastError).
      logger.warn('ai_import_purge_wedged', {
        wedged,
        tenantId: opts.tenantId ?? 'all',
        maxAttempts: MAX_PURGE_ATTEMPTS,
        retryAfterMs: PURGE_RETRY_AFTER_MS,
      })
    }

    logger.info('ai_import_purge_completed', {
      purged,
      failed,
      wedged,
      tenantId: opts.tenantId ?? 'all',
      capped: candidates.length === limit,
    })
    return {
      purged,
      failed,
      wedged,
      remaining: candidates.length === limit,
      inconclusive: wedged < 0,
    }
  },

  async analyze(db: Database, batchId: string, tenantId?: string) {
    const batch = await aiImportsRepository.findBatch(db, batchId, tenantId)
    if (!batch) throw new Error('Import batch was not found')
    const sources = await aiImportsRepository.listSources(db, batchId, tenantId)
    // `listSources` is a newest-`MAX_SOURCES_PER_BATCH` window while
    // `batch.sourceCount` is the true number, so a batch that outgrew the
    // window must never certify a suggestion set as a complete analysis
    // of the upload (MAIN parity).
    const sourceTotal = batch.sourceCount ?? 0
    if (sourceTotal > sources.length) {
      throw new Error(
        `Import batch has ${sourceTotal} sources but only ${sources.length} fit the ${MAX_SOURCES_PER_BATCH}-row analysis window (${sourceTotal - sources.length} would be skipped); split the batch or remove sources`
      )
    }
    const usableSources = sources.filter((source) => source.extractionStatus === 'ready')
    if (usableSources.length === 0) throw new Error('No extracted source is ready for analysis')

    const timestamp = nowIso()
    const suggestionSet = await aiImportsRepository.createSuggestionSet(db, {
      id: crypto.randomUUID(),
      batchId,
      tenantId,
      status: 'generating',
      model: 'deterministic-mvp',
      promptHash: await sha256(batch.intent),
      warningsJson: sources
        .filter((source) => source.extractionStatus !== 'ready')
        .map((source) => `${source.filename ?? source.id}: ${source.extractionStatus}`),
      createdAt: timestamp,
      updatedAt: timestamp,
    })

    const collection = batch.targetCollectionSlug
      ? await collectionsRepository.findBySlug(db, batch.targetCollectionSlug, tenantId)
      : undefined
    if (!collection) throw new Error('Target collection was not found')

    const text = normalizeText(
      usableSources
        .map((source) => source.extractedText ?? JSON.stringify(source.mediaSummaryJson ?? {}))
        .join('\n')
    )
    const citations: ContextCitation[] = [
      ...(await runContextTool(db, {
        tenantId: tenantScope(tenantId),
        batchId,
        suggestionSetId: suggestionSet.id,
        tool: 'cms.getCollectionSchema',
        input: { collectionSlug: collection.slug },
        limits: { maxResults: 1, timeoutMs: 500 },
      })),
      ...(await runContextTool(db, {
        tenantId: tenantScope(tenantId),
        batchId,
        suggestionSetId: suggestionSet.id,
        tool: 'cms.searchEntries',
        input: { query: batch.intent, collectionId: collection.id },
        limits: { maxResults: 5, timeoutMs: 500 },
      })),
      ...(await runContextTool(db, {
        tenantId: tenantScope(tenantId),
        batchId,
        suggestionSetId: suggestionSet.id,
        tool: 'cms.searchAssets',
        input: { query: batch.intent },
        limits: { maxResults: 5, timeoutMs: 500 },
      })),
    ]

    const field = firstTextField(collection)
    const suggestions =
      batch.targetEntryId && field
        ? [
            {
              id: crypto.randomUUID(),
              suggestionSetId: suggestionSet.id,
              tenantId,
              status: 'pending' as const,
              operation: 'update_entry' as const,
              targetCollectionId: collection.id,
              targetCollectionSlug: collection.slug,
              targetEntryId: batch.targetEntryId,
              fieldPath: field.name,
              locale: batch.sourceLocale ?? collection.defaultLocale,
              sourceLocale: batch.sourceLocale ?? collection.defaultLocale,
              suggestedValueJson: text,
              // R15 P3-17: deterministic MVP scores nothing — never fabricate
              // a confidence percentage the review UI presents as measured.
              confidence: 0,
              citationsJson: citations,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]
        : [
            {
              id: crypto.randomUUID(),
              suggestionSetId: suggestionSet.id,
              tenantId,
              status: field ? ('pending' as const) : ('warning' as const),
              operation: field ? ('create_entry' as const) : ('manual' as const),
              targetCollectionId: collection.id,
              targetCollectionSlug: collection.slug,
              fieldPath: field?.name,
              locale: batch.sourceLocale ?? collection.defaultLocale,
              sourceLocale: batch.sourceLocale ?? collection.defaultLocale,
              suggestedValueJson: field ? { [field.name]: text } : text,
              confidence: 0, // R15 P3-17: no fabricated score (see above).
              citationsJson: citations,
              warning: field ? undefined : 'No compatible text field found for automatic command mapping',
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]

    await aiImportsRepository.createSuggestions(db, suggestions)
    await aiImportsRepository.updateSuggestionSet(db, suggestionSet.id, tenantId, { status: 'ready' })
    await aiImportsRepository.updateBatch(db, batch.id, tenantId, { status: 'ready_for_review' })
    return { suggestionSetId: suggestionSet.id, status: 'ready_for_review' as const }
  },

  async getBatchDetail(
    db: Database,
    batchId: string,
    tenantId: string | undefined,
    input: { page?: number; perPage?: number; status?: string } = {}
  ): Promise<ImportBatchDetail> {
    const batch = await aiImportsRepository.findBatch(db, batchId, tenantId)
    if (!batch) throw new Error('Import batch was not found')
    const sources = await aiImportsRepository.listSources(db, batchId, tenantId)
    const suggestionSet = await aiImportsRepository.latestSuggestionSet(db, batchId, tenantId)
    const suggestions = suggestionSet
      ? await aiImportsRepository.listSuggestions(db, suggestionSet.id, tenantId, input)
      : { rows: [], total: 0 }
    return {
      batch,
      sources,
      suggestionSet,
      suggestions,
      localeMatrix: {
        sourceLocale: batch.sourceLocale ?? 'en',
        targetLocales: batch.targetLocalesJson ?? [],
      },
      warnings: suggestionSet?.warningsJson ?? [],
    }
  },

  async updateSuggestion(
    db: Database,
    suggestionId: string,
    tenantId: string | undefined,
    input: { status?: 'pending' | 'accepted' | 'rejected'; editedValue?: unknown }
  ) {
    const suggestion = await aiImportsRepository.findSuggestion(db, suggestionId, tenantId)
    if (!suggestion) throw new Error('Suggestion was not found')
    if (suggestion.status === 'warning') throw new Error('Warning suggestions cannot be accepted')
    if (input.editedValue !== undefined && suggestion.targetCollectionSlug) {
      const collection = await collectionsRepository.findBySlug(db, suggestion.targetCollectionSlug, tenantId)
      if (!collection) throw new Error('Target collection was not found')
      const field = validateField(collection, suggestion.fieldPath)
      if (suggestion.operation === 'update_entry' && !field) {
        throw new Error('Suggestion field path is not valid for target collection')
      }
    }
    return aiImportsRepository.updateSuggestion(db, suggestionId, tenantId, {
      status: input.status,
      editedValueJson: input.editedValue,
    })
  },

  async dryRunSuggestionSet(
    db: Database,
    kv: KVNamespace,
    suggestionSetId: string,
    userId: string,
    tenantId?: string,
    requestMeta?: CommandContext['requestMeta'],
    actorTenantRole?: string,
    actorSuperAdminByEmail?: boolean
  ) {
    const suggestionSet = await aiImportsRepository.findSuggestionSet(db, suggestionSetId, tenantId)
    if (!suggestionSet) throw new Error('Suggestion set was not found')
    const rows = await collectAcceptedSuggestions(db, suggestionSet.id, tenantId)
    const commands = buildCommandPayloads(rows).map((command) => ({
      ...command,
      actor: { userId, source: 'ai' as const },
      dryRun: true,
    }))
    // Nothing accepted means nothing to preview: without this, the dry-run stored the digest
    // of an empty plan and Apply could then report the batch as applied without executing (MAIN parity).
    if (commands.length === 0) {
      throw new Error('Suggestion set has no accepted suggestions to preview; accept suggestions or re-analyze first')
    }
    const context: CommandContext = {
      db,
      kv,
      actor: { userId, source: 'ai' },
      tenantScope: tenantId,
      actorTenantId: tenantId,
      actorTenantRole,
      actorSuperAdminByEmail,
      requestMeta,
    }
    const results: CommandResult[] = []
    for (const command of commands) {
      results.push(await executeCommand(context, command))
    }
    const dryRunHash = await computeCommandsHash(commands)
    await aiImportsRepository.updateSuggestionSet(db, suggestionSet.id, tenantId, {
      status: 'dry_run_ready',
      dryRunHash,
      dryRunPayloadJson: commands,
      dryRunResultJson: results,
    })
    return { commands, commandResults: results, validationErrors: [], dryRunHash }
  },

  async applySuggestionSet(
    db: Database,
    kv: KVNamespace,
    suggestionSetId: string,
    dryRunHash: string,
    userId: string,
    tenantId?: string,
    requestMeta?: CommandContext['requestMeta'],
    actorTenantRole?: string,
    execution?: { env?: Env; executionCtx?: WaitUntilContext; actorSuperAdminByEmail?: boolean }
  ) {
    const suggestionSet = await aiImportsRepository.findSuggestionSet(db, suggestionSetId, tenantId)
    if (!suggestionSet) throw new Error('Suggestion set was not found')
    // A spent set stays spent: without this, a second Apply re-ran every
    // createEntry in the reviewed plan (MAIN parity).
    if (suggestionSet.status === 'applied') {
      throw new Error('Suggestion set is already applied; re-analyze before applying again')
    }
    if (!suggestionSet.dryRunHash || suggestionSet.dryRunHash !== dryRunHash) {
      throw new Error('Latest dry-run hash is required before apply')
    }
    // Re-project the CURRENT accepted rows exactly as the dry-run did.
    // Executing the stored dryRunPayloadJson let a row rejected or edited
    // after the dry-run apply anyway (the stored array was hashed against
    // itself, so the staleness branch could not fire — MAIN parity).
    const rows = await collectAcceptedSuggestions(db, suggestionSet.id, tenantId)
    const slots: { suggestionId: string; command: CommandEnvelope }[] = []
    for (const row of rows) {
      for (const command of buildCommandPayloads([row])) {
        slots.push({
          suggestionId: row.id,
          command: { ...command, actor: { userId, source: 'ai' as const } },
        })
      }
    }
    const plan = slots.map((slot) => slot.command)
    const planHash = await computeCommandsHash(plan)
    if (planHash !== dryRunHash) {
      throw new Error(
        'Dry-run payload is stale: the accepted suggestions changed after the dry-run, run the dry-run again before applying'
      )
    }
    if (plan.length === 0) {
      throw new Error('Suggestion set has no accepted suggestions to apply; accept suggestions or re-analyze first')
    }

    const context: CommandContext = {
      db,
      kv,
      actor: { userId, source: 'ai' },
      tenantScope: tenantId,
      actorTenantId: tenantId,
      actorTenantRole,
      env: execution?.env,
      executionCtx: execution?.executionCtx,
      actorSuperAdminByEmail: execution?.actorSuperAdminByEmail,
      requestMeta,
    }
    // AI-originated executions require a verified preview receipt (engine
    // enforcement). Mint one for the reviewed plan; the hash check above
    // guarantees the plan is what the reviewer saw (MAIN parity).
    const receipt = await createPreviewReceipt({ commands: plan, userId, tenantId, kv })
    // Per-row durable replay keys (set+row identity, never position/content):
    // a retry after a partial failure replays the succeeded prefix from the
    // ledger instead of re-applying it. The row whose last attempt failed
    // runs keyless — its terminal ledger reservation would otherwise wedge
    // the retry behind its own prior failure (MAIN parity).
    const priorResults = (suggestionSet.commandResultJson ?? []) as CommandResult[]
    // R13 P1-3 (MAIN parity): a ledger LOCK (CONCURRENT_REQUEST /
    // IDEMPOTENCY_CONFLICT) means the row's outcome is unknown, not failed —
    // it KEEPS its key so the retry replays/takes over the slot instead of
    // minting a fresh command id and duplicating a committed row. Only real
    // failures reattempt keyless, and the pass continues past locks.
    const REPLAY_LOCK_ERROR_CODES = new Set(['CONCURRENT_REQUEST', 'IDEMPOTENCY_CONFLICT'])
    const reattemptIndexes = new Set<number>()
    priorResults.forEach((r, i) => {
      if (r.status === 'failed' && !REPLAY_LOCK_ERROR_CODES.has(r.error?.code ?? '')) {
        reattemptIndexes.add(i)
      }
    })
    const results: CommandResult[] = []
    for (const [index, slot] of slots.entries()) {
      const base = {
        ...slot.command,
        dryRun: false,
        idempotencyKey: reattemptIndexes.has(index)
          ? undefined
          : await deriveIdempotencyKey('ai-import', [suggestionSet.id, slot.suggestionId]),
      }
      const envelopeToRun =
        slots.length > 1
          ? { ...base, previewReceipt: undefined, transactionId: receipt.receiptId }
          : { ...base, previewReceipt: receipt.receiptId }
      const result = await executeCommand(context, envelopeToRun)
      results.push(result)
      if (result.status === 'failed' && !REPLAY_LOCK_ERROR_CODES.has(result.error?.code ?? '')) break
    }
    // The receipt is spent either way: earlier commands already persisted.
    await markPreviewReceiptConsumed(receipt.receiptId, kv, tenantId)
    const failed = results.some((result) => result.status === 'failed')
    await aiImportsRepository.updateSuggestionSet(db, suggestionSet.id, tenantId, {
      status: failed ? 'ready' : 'applied',
      commandResultJson: results,
    })
    if (!failed) {
      await aiImportsRepository.updateBatch(db, suggestionSet.batchId, tenantId, {
        status: 'applied',
        appliedCommandId: results[0]?.commandId,
      })
    }
    return { commands: plan, commandResults: results, status: failed ? 'partial_failure' : 'applied' }
  },

  async stageWordPressImport(
    db: Database,
    collectionSlug: string,
    wxrXml: string,
    options?: {
      postType?: string
      defaultStatus?: 'draft' | 'published'
      userId?: string
      tenantId?: string
    }
  ): Promise<StageWordPressResult> {
    const collection = await collectionsRepository.findBySlug(db, collectionSlug, options?.tenantId)
    if (!collection) {
      throw new Error(`Target collection '${collectionSlug}' was not found`)
    }
    return stageWordPressImportCommands(wxrXml, collection.id, {
      postType: options?.postType,
      defaultStatus: options?.defaultStatus,
      actorUserId: options?.userId,
    })
  },
}
