import type { CommandContext } from '@/commands/engine'
import { executeCommand } from '@/commands/engine'
import { assetsRepository } from '@/assets/assets.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import type { CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/env'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { aiImportSources } from '@/database/schema/ai-imports.schema'
import { and, asc, eq, isNull, lte } from 'drizzle-orm'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { MAX_PER_PAGE } from '@/shared/utils/pagination'
import { runContextTool, type ContextCitation } from './context/context-gateway'
import { aiImportsRepository, type AiImportBatch, type AiSuggestion } from './imports.repository'
import {
  computeCommandsHash,
  createPreviewReceipt,
  markPreviewReceiptConsumed,
} from './preview-receipt.service'
import {
  stageWordPressImportCommands,
  parseWordPressWxr,
  gutenbergToTipTap,
  type WordPressPostItem,
  type StageWordPressResult,
} from './wordpress-wxr-parser'

export {
  stageWordPressImportCommands,
  parseWordPressWxr,
  gutenbergToTipTap,
  type WordPressPostItem,
  type StageWordPressResult,
}

const TEXT_LIMIT = 100_000
const FILE_LIMIT = 5_000_000
const RETENTION_DAYS = 30
/**
 * Hard ceiling on sources per batch. `listSources` reads the newest
 * `MAX_PER_PAGE` rows in one window, so a batch larger than the read window could
 * only ever be analyzed as a silent subset; capping the inbound writes at the same
 * number is what makes the window provably complete.
 */
export const MAX_SOURCES_PER_BATCH = MAX_PER_PAGE
/** Byte ceilings the controller converts into pre-parse request budgets. */
export const MAX_SOURCE_TEXT_BYTES = TEXT_LIMIT
export const MAX_SOURCE_FILE_BYTES = FILE_LIMIT
/**
 * Accepted suggestions one dry-run/apply may project. Paging stops here and the read
 * is refused (never truncated) past it: every suggestion turns into a sequential
 * command against live content, so an unbounded set is both a wall-clock and a
 * blast-radius risk on a Worker invocation.
 */
const MAX_APPLIED_SUGGESTIONS = 1_000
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

export type CreateImportBatchInput = {
  intent: string
  targetCollectionSlug?: string
  targetEntryId?: string
  sourceLocale?: string
  targetLocales?: string[]
}

export type AddImportSourceInput =
  | { kind: 'text'; text: string }
  | { kind: 'file'; file: File }
  | { kind: 'asset'; existingAssetId: string }

export type ImportBatchDetail = {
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

/** Longest sanitized filename component allowed inside an R2 key. */
const KEY_NAME_LIMIT = 96

/**
 * Turn a client-supplied filename into ONE safe R2 key component.
 *
 * `File.name` arriving on a multipart request is attacker-controlled text: it
 * can carry path separators (`curl` sends the raw part filename, and
 * `..`/absolute paths survive into the key) or sanitize to nothing at all. The
 * asset pipeline already guards the same input by allowlisting characters
 * (`r2-keys.ts:31`); the import path did not, so a name like
 * `../../tenant-b/x.jpg` used to be appended verbatim to
 * `<tenant>/ai-imports/<batch>/<source>/`, writing the object outside the
 * prefix the GC and the retention sweep both assume.
 *
 * Separators are dropped by taking the basename (both `/` and `\`), everything
 * outside `[A-Za-z0-9._-]` becomes `-`, and a result that is empty or pure dots
 * falls back to the caller's unique id rather than producing a `.`/`..` segment.
 */
export function sanitizeKeyComponent(name: string, fallback: string): string {
  const basename = name.split(/[/\\]/).pop() ?? ''
  const cleaned = basename.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, KEY_NAME_LIMIT)
  if (!cleaned || /^\.+$/.test(cleaned)) return fallback
  return cleaned
}

export type PurgeExpiredSourcesResult = {
  purged: number
  failed: number
  /** True when the read was capped, i.e. more expired rows are owed work. */
  remaining: boolean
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

/** An apply outcome tagged with the canonical hash of the command that produced it. */
type ApplyOutcome = CommandResult & { commandHash?: string }

/**
 * Every `accepted` suggestion of a set, paged to convergence.
 *
 * `listSuggestions` clamps `perPage` to 100 and returns the real `total`, so a
 * single-window read silently drops suggestion 101+ while the caller stamps the set
 * `applied`. Refusing past `MAX_APPLIED_SUGGESTIONS` (naming the overflow) and
 * stopping on a page that yields nothing new are both fail-closed: a truncated
 * review must never look like a completed apply.
 */
async function collectAcceptedSuggestions(
  db: Database,
  suggestionSetId: string,
  tenantId?: string
): Promise<AiSuggestion[]> {
  const rows: AiSuggestion[] = []
  const seen = new Set<string>()
  for (let page = 1; ; page += 1) {
    const window = await aiImportsRepository.listSuggestions(db, suggestionSetId, tenantId, {
      perPage: MAX_PER_PAGE,
      page,
      status: 'accepted',
    })
    if (window.total > MAX_APPLIED_SUGGESTIONS) {
      throw new Error(
        `AI import review supports at most ${MAX_APPLIED_SUGGESTIONS} accepted suggestions per set (${window.total} accepted, ${window.total - MAX_APPLIED_SUGGESTIONS} over the cap); narrow the selection before the dry-run`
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

/**
 * Project accepted rows into the reviewed command plan. Both the dry-run hash and
 * the apply execution source come from THIS function, so the two are comparable;
 * `dryRunPayloadJson` stays as evidence of what was reviewed, never as the payload
 * that runs.
 *
 * The rows are re-sorted here because `listSuggestions` orders by `createdAt` alone and
 * `analyze` stamps every suggestion of a set with the same millisecond: without a unique
 * tie-break the two projections could differ by ORDER alone, and the plan digest (which is
 * order-sensitive) would report a stale dry-run for a review nobody touched.
 */
function planCommandsFromRows(rows: AiSuggestion[], userId: string): CommandEnvelope[] {
  const ordered = [...rows].sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id)
  )
  return buildCommandPayloads(ordered).map((command) => ({
    ...command,
    actor: { userId, source: 'ai' as const },
    dryRun: true,
  }))
}

/**
 * Prior successful outcomes, grouped by the canonical hash of the command they describe.
 * A list per hash (not a set of hashes) so a plan containing two canonically identical
 * commands consumes only as many skips as there were actual successes.
 */
function priorAppliedResults(stored: unknown[] | null | undefined): Map<string, ApplyOutcome[]> {
  const applied = new Map<string, ApplyOutcome[]>()
  for (const entry of (stored ?? []) as Partial<ApplyOutcome>[]) {
    if (entry?.status === 'success' && typeof entry.commandHash === 'string' && entry.commandId) {
      const prior = applied.get(entry.commandHash) ?? []
      prior.push(entry as ApplyOutcome)
      applied.set(entry.commandHash, prior)
    }
  }
  return applied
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
      const collection = await collectionsRepository.findBySlug(db, input.targetCollectionSlug, tenantScope(tenantId))
      if (!collection) throw new Error('Target collection was not found')
    }
    if (input.targetEntryId) {
      const entry = await entriesRepository.findById(db, input.targetEntryId, tenantScope(tenantId))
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

  async addSource(
    db: Database,
    env: Env,
    batchId: string,
    input: AddImportSourceInput,
    tenantId?: string
  ) {
    const batch = await aiImportsRepository.findBatch(db, batchId, tenantId)
    if (!batch) throw new Error('Import batch was not found')
    // Inbound bound: without it a caller could queue an unbounded number of source
    // rows that `analyze` can never read back (newest 100 only), i.e. a permanent
    // invisible write amplification.
    if ((batch.sourceCount ?? 0) >= MAX_SOURCES_PER_BATCH) {
      throw new Error(
        `Import batch supports at most ${MAX_SOURCES_PER_BATCH} sources (${batch.sourceCount} already added)`
      )
    }

    const timestamp = nowIso()
    if (input.kind === 'text') {
      const rawBytes = new TextEncoder().encode(input.text).byteLength
      // Byte-accurate size bound BEFORE `normalizeText`: the whole-buffer
      // `replace(/\s+/g, ' ')` must not run on an attacker-sized string only for the
      // caller to be told it was too large, and `length` under-reports UTF-8.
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
      // Tenant-scoped existence check: the id is echoed back through
      // GET /import-batches/:batchId, so an unvalidated write would turn the batch
      // detail into a cross-tenant asset-existence oracle.
      const asset = await assetsRepository.findById(db, existingAssetId, tenantId)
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
    // One sanitized component, never the raw client string: the prefix below is
    // what the retention sweep and R2 GC rely on when they key-match later.
    const r2ObjectKey = `${tenantScope(tenantId)}/ai-imports/${batchId}/${sourceId}/${sanitizeKeyComponent(file.name, sourceId)}`
    await env.MEDIA.put(r2ObjectKey, bytes, {
      httpMetadata: { contentType },
      customMetadata: { tenantId: tenantScope(tenantId), batchId },
    })

    const isText = TEXT_CONTENT_TYPES.has(contentType)
    const extractedText = isText ? normalizeText(new TextDecoder().decode(bytes)) : undefined
    // R2-then-DB: compensate the uploaded object when the DB insert fails.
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

  /**
   * Enforce the `expiresAt` retention promise on import sources.
   *
   * Every source is written with `expiresAt = now + RETENTION_DAYS`
   * (text/asset/file legs of `addSource`), and the schema already carries the
   * matching `purged_at` / `purge_audit_json` ledger columns
   * (drizzle/migrations/0022_ai_import_suggestions.sql:31-32) — but until now
   * nothing ever read `expiresAt`, so uploads and extracted text lived forever.
   * This is the missing reader:
   *   - an expired source carrying an R2 object has that object deleted, and is
   *     only stamped once the delete actually lands (a lost delete must stay
   *     retryable, so a missing/throwing MEDIA binding counts as `failed`);
   *   - an expired source whose content lives in D1 (kind 'text', no object)
   *     has `extractedText` cleared, which is the payload the promise covers;
   *   - `purged_at` + `purge_audit_json` make it idempotent and auditable.
   *
   * `tenantId` is optional by design: omitted, this is an explicit system-wide
   * sweep (the same documented convention as `r2GcRepository.claimPending`).
   * Callers holding a tenant boundary must pass it. The read is capped because
   * no index covers (purged_at, expires_at) — adding one needs a migration,
   * which this lane may not touch, so the sweep bounds its own fan-out instead.
   */
  async purgeExpiredSources(
    db: Database,
    env: Env | undefined,
    opts: { tenantId?: string; now?: number; limit?: number } = {}
  ): Promise<PurgeExpiredSourcesResult> {
    const empty: PurgeExpiredSourcesResult = { purged: 0, failed: 0, remaining: false }
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return empty

    const nowIso = new Date(opts.now ?? Date.now()).toISOString()
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50) || 50))

    let candidates: Array<typeof aiImportSources.$inferSelect>
    try {
      const chain = db
        .select()
        .from(aiImportSources)
        .where(
          and(
            isNull(aiImportSources.purgedAt),
            lte(aiImportSources.expiresAt, nowIso),
            ...(opts.tenantId ? [eq(aiImportSources.tenantId, opts.tenantId)] : [])
          )
        )
        .orderBy(asc(aiImportSources.expiresAt)) as unknown as {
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
      return empty
    }

    if (candidates.length === 0) return empty

    let purged = 0
    let failed = 0
    for (const source of candidates) {
      const objectKey = source.r2ObjectKey?.trim()
      if (objectKey) {
        const media = env?.MEDIA
        if (!media || typeof media.delete !== 'function') {
          failed++
          continue
        }
        try {
          await media.delete(objectKey)
        } catch (err) {
          logger.warn('ai_import_purge_object_failed', {
            sourceId: source.id,
            tenantId: source.tenantId,
            error: err instanceof Error ? err.message : String(err),
          })
          failed++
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
          error: err instanceof Error ? err.message : String(err),
        })
        failed++
      }
    }

    logger.info('ai_import_purge_completed', {
      purged,
      failed,
      tenantId: opts.tenantId ?? 'all',
      capped: candidates.length === limit,
    })
    return { purged, failed, remaining: candidates.length === limit }
  },

  async analyze(db: Database, batchId: string, tenantId?: string) {
    const batch = await aiImportsRepository.findBatch(db, batchId, tenantId)
    if (!batch) throw new Error('Import batch was not found')
    const sources = await aiImportsRepository.listSources(db, batchId, tenantId)
    // `listSources` is a newest-`MAX_SOURCES_PER_BATCH` window while
    // `batch.sourceCount` is the true number, so a batch that outgrew the window must
    // never certify a suggestion set as a complete analysis of the upload.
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
      ? await collectionsRepository.findBySlug(db, batch.targetCollectionSlug, tenantScope(tenantId))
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
              confidence: 70,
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
              confidence: field ? 65 : 0,
              citationsJson: citations,
              warning: field ? undefined : 'No compatible text field found for automatic command mapping',
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ]

    // Batch set + suggestions: suggestion-set status and suggestion rows are
    // written as separate statements (no cross-table batch here); failures
    // throw (no silent swallow) and apply() below surfaces partial_failure.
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
      const collection = await collectionsRepository.findBySlug(db, suggestion.targetCollectionSlug, tenantScope(tenantId))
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
    requestMeta?: CommandContext['requestMeta']
  ) {
    const suggestionSet = await aiImportsRepository.findSuggestionSet(db, suggestionSetId, tenantId)
    if (!suggestionSet) throw new Error('Suggestion set was not found')
    const rows = await collectAcceptedSuggestions(db, suggestionSet.id, tenantId)
    const commands = planCommandsFromRows(rows, userId)
    // Nothing accepted means nothing to preview: without this, the dry-run stored the digest
    // of an empty plan and Apply could then report the batch as applied without executing.
    if (commands.length === 0) {
      throw new Error('Suggestion set has no accepted suggestions to preview; accept suggestions or re-analyze first')
    }
    const context: CommandContext = {
      db,
      kv,
      actor: { userId, source: 'ai' },
      tenantScope: tenantId,
      requestMeta,
    }
    const results: CommandResult[] = []
    for (const command of commands) {
      results.push(await executeCommand(context, command))
    }
    // Canonical (timestamp-free) digest: the apply pass re-projects the same rows
    // later, and `nowIso()` inside each envelope must not be what decides staleness.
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
    requestMeta?: CommandContext['requestMeta']
  ) {
    const suggestionSet = await aiImportsRepository.findSuggestionSet(db, suggestionSetId, tenantId)
    if (!suggestionSet) throw new Error('Suggestion set was not found')
    // A spent set stays spent: without this, a second Apply re-ran every
    // `create_entry` in the reviewed plan.
    if (suggestionSet.status === 'applied') {
      throw new Error('Suggestion set is already applied; re-analyze before applying again')
    }
    if (!suggestionSet.dryRunHash || suggestionSet.dryRunHash !== dryRunHash) {
      throw new Error('Latest dry-run hash is required before apply')
    }

    // The execution source is the CURRENT accepted rows, re-projected exactly as the
    // dry-run projected them. `dryRunPayloadJson` is evidence of what was reviewed —
    // trusting it let a row rejected or edited after the dry-run apply anyway (the
    // stored array was hashed against itself, so the staleness branch could not fire).
    const rows = await collectAcceptedSuggestions(db, suggestionSet.id, tenantId)
    const plan = planCommandsFromRows(rows, userId)
    const planHash = await computeCommandsHash(plan)
    if (planHash !== suggestionSet.dryRunHash) {
      logger.warn('ai_import_apply_stale_dry_run', {
        suggestionSetId: suggestionSet.id,
        tenantId: tenantScope(tenantId),
        acceptedNow: plan.length,
        reviewed: (suggestionSet.dryRunPayloadJson ?? []).length,
      })
      incrementMetric('ai_import_apply_total', { outcome: 'stale' })
      throw new Error(
        'Dry-run payload is stale: the accepted suggestions changed after the dry-run, run the dry-run again before applying'
      )
    }

    // Reachable only for a set whose empty dry-run predates the dry-run guard above: the
    // staleness check passes (empty matches empty), so refuse here rather than mark the
    // batch applied with nothing executed.
    if (plan.length === 0) {
      incrementMetric('ai_import_apply_total', { outcome: 'empty' })
      throw new Error('Suggestion set has no accepted suggestions to apply; accept suggestions or re-analyze first')
    }

    const planHashes = await Promise.all(plan.map((command) => computeCommandsHash([command])))
    const alreadyApplied = priorAppliedResults(suggestionSet.commandResultJson)
    const outcomes: (ApplyOutcome | undefined)[] = Array.from({ length: plan.length })
    const pending: { index: number; command: CommandEnvelope; commandHash: string }[] = []
    plan.forEach((command, index) => {
      const commandHash = planHashes[index] as string
      // Carried forward verbatim (real command id and executedAt included) so the cursor
      // survives this pass instead of being lost or restated.
      const prior = alreadyApplied.get(commandHash)?.shift()
      if (prior) {
        outcomes[index] = prior
        return
      }
      pending.push({ index, command, commandHash })
    })

    const context: CommandContext = {
      db,
      kv,
      actor: { userId, source: 'ai' },
      tenantScope: tenantId,
      requestMeta,
    }
    // AI-originated executions require a verified preview receipt (engine
    // enforcement). Mint one for the reviewed plan; the hash check above guarantees
    // the plan is what the reviewer saw.
    const receipt = await createPreviewReceipt({ commands: plan, userId, tenantId, kv })
    for (const { index, command, commandHash } of pending) {
      const envelopeToRun =
        pending.length > 1
          ? { ...command, dryRun: false, previewReceipt: undefined, transactionId: receipt.receiptId }
          : { ...command, dryRun: false, previewReceipt: receipt.receiptId }
      const result = await executeCommand(context, envelopeToRun)
      outcomes[index] = { ...result, commandHash }
      if (result.status === 'failed') break
    }
    const results = outcomes.filter((outcome): outcome is ApplyOutcome => outcome !== undefined)
    const failed = results.some((result) => result.status === 'failed')
    const lastSuccess = [...results].reverse().find((result) => result.status === 'success')
    if (!failed) {
      await markPreviewReceiptConsumed(receipt.receiptId, kv, tenantId)
    } else {
      logger.warn('ai_import_apply_partial_failure', {
        suggestionSetId: suggestionSet.id,
        tenantId: tenantScope(tenantId),
        planned: plan.length,
        attempted: results.length,
        succeeded: results.filter((result) => result.status === 'success').length,
        skippedOnRetry: plan.length - pending.length,
      })
    }
    incrementMetric('ai_import_apply_total', { outcome: failed ? 'partial_failure' : 'applied' })
    await aiImportsRepository.updateSuggestionSet(db, suggestionSet.id, tenantId, {
      // `commandResultJson` doubles as the apply cursor: each entry carries the
      // canonical hash of the command it describes, so a retry after a partial
      // failure skips what already landed instead of duplicating it.
      status: failed ? 'ready' : 'applied',
      commandResultJson: results,
    })
    if (!failed) {
      await aiImportsRepository.updateBatch(db, suggestionSet.batchId, tenantId, {
        status: 'applied',
        appliedCommandId: lastSuccess?.commandId,
      })
    }
    return {
      commands: plan.map((command) => ({ ...command, dryRun: false })),
      commandResults: results,
      status: failed ? ('partial_failure' as const) : ('applied' as const),
      plannedCount: plan.length,
      attemptedCount: pending.length,
      skippedCount: plan.length - pending.length,
    }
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
    const collection = await collectionsRepository.findBySlug(db, collectionSlug, tenantScope(options?.tenantId))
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
