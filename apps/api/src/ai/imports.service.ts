import type { CommandContext } from '@/commands/engine'
import type { WaitUntilContext } from '@/commands/deferred-work'
import { executeCommand } from '@/commands/engine'
import { assetsRepository } from '@/assets/assets.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import type { CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/env'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { aiImportSources } from '@/database/schema/ai-imports.schema'
import { and, asc, count, eq, isNull, lte, sql } from 'drizzle-orm'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { MAX_PER_PAGE } from '@/shared/utils/pagination'
import { IDEMPOTENCY_KEY_MAX_LENGTH } from '@/shared/utils/idempotency-key'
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
 * Purge attempt budget (round-8 Defect 1): a row whose delete/stamp fails is
 * stamped with `purgeAttempts` inside `purge_audit_json` (no new column — the
 * drizzle journal is deliberately desynchronized, a migration is not available).
 * After MAX_PURGE_ATTEMPTS consecutive failed cycles the row drops out of the
 * candidate window — so it cannot own the `limit`-sized window forever — and is
 * only re-probed once per PURGE_RETRY_AFTER_MS. At the 15-minute cadence that is
 * 5 cycles (~75 min) of budget, then a daily probe instead of a permanent wedge.
 */
export const MAX_PURGE_ATTEMPTS = 5
export const PURGE_RETRY_AFTER_MS = 24 * 60 * 60 * 1000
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
 *
 * The number is derived from a MEASURED per-command cost, not from a round guess.
 * `apps/api/src/tests/ai/r6y-apply-replay.test.ts` runs accepted rows through the real
 * engine on real SQLite and counts every D1/KV round trip; the marginal cost of one more
 * command in a pass is:
 *
 *   dry-run  ≈  4 subrequests /  4 D1 statements
 *   apply    ≈ 11 subrequests / 14 D1 statements  (ledger read + slot reservation,
 *              handler writes, the processed_commands + audit + outbox commit batch,
 *              change-log, cache invalidation)
 *
 * Cloudflare allows 1,000 subrequests per invocation (the figure this repo already
 * budgets against, see `cache/cache-warming.ts:13`), so the arithmetic ceiling is
 * ~(1000 - ~12 fixed) / 11 ≈ 90 commands, and D1's own per-invocation statement ceiling
 * (~950 statements) binds earlier at ~68. 60 keeps a working margin under BOTH for a
 * pass whose cost varies per command (a create that invalidates more cache tags costs
 * more round trips than the fixture's), and matches the 48/100/150 in-invocation budgets
 * elsewhere in this repo. Above the cap the request is refused with the overflow named,
 * never truncated: a silent subset that then stamps the set `applied` is worse than a
 * refusal. Owner-facing trade-off: imports larger than 60 accepted suggestions must be
 * split across batches — there is deliberately no chunked/queued apply here, because
 * that would need durable per-row job state this lane may not add.
 */
export const MAX_APPLIED_SUGGESTIONS = 60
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
type ApplyOutcome = CommandResult & { commandHash?: string; suggestionId?: string }

/** Namespace for the server-derived apply key; see `deriveApplyIdempotencyKey`. */
const APPLY_KEY_PREFIX = 'ai-import'

/**
 * The durable replay guard for one applied suggestion.
 *
 * `engine.ts:1203` only dedupes through `processed_commands` when the envelope names an
 * idempotency key; keyless envelopes get `crypto.randomUUID()` and a replay is therefore
 * a second live mutation. The key is derived from SET IDENTITY + SUGGESTION ROW ID:
 *
 *  - NOT from command content. `computeCommandsHash` already is the content identity,
 *    and reusing it here would make two accepted rows that happen to project the same
 *    `createEntry` (the `Same title` case) collide on one ledger slot, so the reviewer's
 *    intentional duplicate create would be silently swallowed as "already applied".
 *    A content key would also collide with the hash cursor below — the two mechanisms
 *    have to stay independent or one masks a bug in the other.
 *  - NOT from plan position. `planCommandsFromRows` sorts by `createdAt desc, id asc`,
 *    so rejecting any row shifts every later row to a new index; an index-derived key
 *    would then re-serve a DIFFERENT row's terminal success and silently skip a command
 *    that never ran. Row identity is stable across re-projection and re-preview.
 *  - Set identity keeps two sets that import the same source text independent.
 *
 * Tenant isolation does not need a scope in the key: the engine namespaces by
 * `ctx.syncChannel`, which the AI-import context never sets, so these rows land in the
 * unscoped `idem_<key>` namespace. That is safe because `suggestionSetId` is a UUID
 * owned by one tenant, and a guessed collision still fails closed — `checkIdempotency`
 * compares the stored actor and payload and answers `IDEMPOTENCY_CONFLICT` rather than
 * replaying another principal's outcome.
 */
async function deriveApplyIdempotencyKey(suggestionSetId: string, suggestionId: string): Promise<string> {
  const direct = `${APPLY_KEY_PREFIX}:${suggestionSetId}:${suggestionId}`
  if (direct.length <= IDEMPOTENCY_KEY_MAX_LENGTH) return direct
  // Ids are UUIDs (83 chars total), so this only fires for a legacy row with an
  // oversized id. Digest instead of truncating: a truncated key collides across rows,
  // and a collision here silently suppresses a mutation rather than duplicating one.
  return `${APPLY_KEY_PREFIX}:${await sha256(`${suggestionSetId}:${suggestionId}`)}`
}

/**
 * Rows whose LAST recorded attempt was a real execution failure. The engine
 * terminalizes a failed execution into the same ledger slot, so re-deriving that key
 * would answer every retry with the stored failure and wedge the set forever. Those
 * rows run keyless (the pre-existing behaviour); every other row — including one the
 * aborted pass never reached — is keyed.
 *
 * A ledger LOCK answer is deliberately NOT in this set. `CONCURRENT_REQUEST` (another
 * holder owns the slot, e.g. the reservation left behind by a killed invocation) and
 * `IDEMPOTENCY_CONFLICT` mean the row's outcome is unknown, not that it failed:
 * dropping its key there would let the next pass mint a fresh random command id and
 * write a second copy of whatever the killed pass had already committed. Keeping the
 * key means the retry reads the slot again and either replays the committed outcome or,
 * once `COMMAND_IDEMPOTENCY_STALE_LEASE_MS` elapses, takes the abandoned reservation
 * over (`commands.repository.ts:takeOverStaleCommandSlot`).
 */
const REPLAY_LOCK_ERROR_CODES = new Set(['CONCURRENT_REQUEST', 'IDEMPOTENCY_CONFLICT'])

function priorFailedSuggestionIds(stored: unknown[] | null | undefined): Set<string> {
  const failed = new Set<string>()
  for (const entry of (stored ?? []) as Partial<ApplyOutcome>[]) {
    if (typeof entry?.suggestionId !== 'string') continue
    const code = entry.error?.code ?? ''
    if (entry.status === 'failed' && !REPLAY_LOCK_ERROR_CODES.has(code)) failed.add(entry.suggestionId)
    else failed.delete(entry.suggestionId)
  }
  return failed
}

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

/** A projected command plus the accepted row it came from (the replay-key identity). */
type PlanSlot = { command: CommandEnvelope; suggestionId: string }

/**
 * Project accepted rows into `{ command, suggestionId }` slots, in plan order.
 *
 * One `buildCommandPayloads` call per ordered row keeps the row->command mapping in the
 * single place that defines it (`buildCommandPayloads` decides which rows project at all),
 * so the id that rides alongside a command can never drift out of its command.
 */
function planSlotsFromRows(rows: AiSuggestion[], userId: string): PlanSlot[] {
  const ordered = [...rows].sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id)
  )
  const slots: PlanSlot[] = []
  for (const row of ordered) {
    for (const command of buildCommandPayloads([row])) {
      slots.push({
        command: { ...command, actor: { userId, source: 'ai' as const }, dryRun: true },
        suggestionId: row.id,
      })
    }
  }
  return slots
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
  return planSlotsFromRows(rows, userId).map((slot) => slot.command)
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
   * `tenantId` is optional by design: OMITTED, this is an explicit system-wide
   * sweep (the same documented convention as `r2GcRepository.claimPending`). An
   * empty string is a (non-matching) tenant filter, NOT "all tenants" — the scope
   * test uses `!== undefined`, consistent with the webhook prunes. Callers holding
   * a tenant boundary must pass it. The read is capped because no index covers
   * (purged_at, expires_at) — adding one needs a migration, which this lane may not
   * touch, so the sweep bounds its own fan-out instead.
   *
   * Head-of-line wedge protection (round-8 Defect 1): every failure branch writes a
   * `{ reason: 'purge_attempt_failed', purgeAttempts, lastAttemptAt, lastFailureStage,
   * lastError }` marker into the existing `purge_audit_json` ledger column. Candidate
   * selection excludes rows with `purgeAttempts >= MAX_PURGE_ATTEMPTS` until
   * `lastAttemptAt` is older than PURGE_RETRY_AFTER_MS (a daily re-probe), and orders
   * rows with any attempts behind fresh ones, so a permanently failing row consumes at
   * most 5 window slots and never starves rows 51+ past their expiry. The result
   * reports `wedged` explicitly instead of letting `failed/remaining` imply
   * convergence, and the cron wrapper surfaces it (`ai_import_purge_wedged` warn +
   * a failing sweep) so the wedge is operator-visible, not a silent healthy loop.
   */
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
    requestMeta?: CommandContext['requestMeta'],
    actorTenantRole?: string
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
      actorTenantId: tenantId,
      actorTenantRole,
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
    requestMeta?: CommandContext['requestMeta'],
    // Ticket 42: without env/executionCtx the applied commands run blind —
    // `update_entry` on a published row calls `indexPublishedEntry(ctx.db,
    // ctx.env, …)` and silently skips the Vectorize upsert, and deferred
    // work detaches onto a bare promise the runtime may kill.
    execution?: { env?: Env; executionCtx?: WaitUntilContext },
    actorTenantRole?: string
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
    const slots = planSlotsFromRows(rows, userId)
    const plan = slots.map((slot) => slot.command)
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
    // Keys are derived for EVERY slot (the skipped ones cost nothing to name) so the
    // mapping stays positional with the plan and one derivation site owns the format.
    const applyKeys = await Promise.all(
      slots.map((slot) => deriveApplyIdempotencyKey(suggestionSet.id, slot.suggestionId))
    )
    const alreadyApplied = priorAppliedResults(suggestionSet.commandResultJson)
    const reattempted = priorFailedSuggestionIds(suggestionSet.commandResultJson)
    const outcomes: (ApplyOutcome | undefined)[] = Array.from({ length: plan.length })
    const pending: {
      index: number
      command: CommandEnvelope
      commandHash: string
      suggestionId: string
      idempotencyKey: string
    }[] = []
    plan.forEach((command, index) => {
      const commandHash = planHashes[index] as string
      // Carried forward verbatim (real command id and executedAt included) so the cursor
      // survives this pass instead of being lost or restated.
      const prior = alreadyApplied.get(commandHash)?.shift()
      if (prior) {
        outcomes[index] = prior
        return
      }
      const slot = slots[index]
      if (!slot) return
      pending.push({
        index,
        command,
        commandHash,
        suggestionId: slot.suggestionId,
        idempotencyKey: applyKeys[index] as string,
      })
    })

    const context: CommandContext = {
      db,
      kv,
      env: execution?.env,
      executionCtx: execution?.executionCtx,
      actor: { userId, source: 'ai' },
      tenantScope: tenantId,
      actorTenantId: tenantId,
      actorTenantRole,
      requestMeta,
    }
    // AI-originated executions require a verified preview receipt (engine
    // enforcement). Mint one for the reviewed plan; the hash check above guarantees
    // the plan is what the reviewer saw.
    const receipt = await createPreviewReceipt({ commands: plan, userId, tenantId, kv })
    for (const { index, command, commandHash, suggestionId, idempotencyKey } of pending) {
      // `reattempted` rows run keyless on purpose — see `priorFailedSuggestionIds`.
      // The key is invisible to `computeCommandsHash` (canonicalization keeps
      // type/payload/actor/optimisticVersion only), so adding it here cannot desync
      // the plan digest from the preview receipt it was minted against.
      const key = reattempted.has(suggestionId) ? undefined : idempotencyKey
      const base = { ...command, dryRun: false, idempotencyKey: key }
      const envelopeToRun =
        pending.length > 1
          ? { ...base, previewReceipt: undefined, transactionId: receipt.receiptId }
          : { ...base, previewReceipt: receipt.receiptId }
      const result = await executeCommand(context, envelopeToRun)
      outcomes[index] = { ...result, commandHash, suggestionId }
      // Stop the pass on a real failure (the reviewed plan is no longer trustworthy),
      // but skip past a ledger LOCK: a slot another holder owns — typically the
      // reservation a killed invocation left behind — says nothing about the rows after
      // it, and breaking here would strand the whole remaining tail until the takeover
      // lease expires. The skipped row keeps its key (`priorFailedSuggestionIds`) and
      // lands on the next pass.
      if (result.status === 'failed' && !REPLAY_LOCK_ERROR_CODES.has(result.error?.code ?? '')) break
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
      // TWO GUARDS, DIFFERENT JOBS — do not delete either one as a duplicate.
      //  - `commandResultJson` (this write) is the REPORTING cursor: entries carry the
      //    canonical hash of the command they describe plus its `suggestionId`, so a
      //    retry can echo the original `commandId`/`executedAt` instead of restating
      //    them, keep `skippedCount` honest, and tell `priorFailedSuggestionIds` which
      //    rows must run keyless. It is written AFTER the loop, so it only survives a
      //    pass that returns: a wall-clock kill or a failing write here loses it.
      //  - The per-row `idempotencyKey` above is the DURABLE replay guard. The ledger
      //    row commits inside the same `db.batch()` as the mutation it describes
      //    (`recordCommand`), so it survives exactly when the content does, and the
      //    retry is answered from it instead of re-running the handler.
      // If the cursor is ever removed, the replay guard must stay; if the key is ever
      // removed, this path goes back to duplicating content on "let me click Apply
      // again".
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
