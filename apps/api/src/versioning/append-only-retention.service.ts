import { and, asc, desc, eq, gt, inArray, lt, ne, sql, type SQLWrapper } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { auditLog, changeLog, processedCommands, schemaSnapshots } from '@/database/schema'
import { logger } from '@/observability/logger'

/**
 * Retention for the four append-only tables that had NO prune path at all.
 *
 * `entry_versions` is the only append-only table this repo ever pruned
 * (`retention.service.enforceRetention`). `change_log`, `audit_log`,
 * `processed_commands` and `schema_snapshots` were write-only in production:
 * every command execution, every content change and every audit event appended a
 * row that nothing ever removed, so D1 storage only ever grew.
 *
 * This module reuses that house discipline instead of inventing a second
 * vocabulary: keep-N + max-age policy, an explicit protected set that is never
 * touched, fail-closed when the protected row cannot be identified, a dry-run
 * sibling on the same predicate, bounded batched deletes, and a structured result.
 *
 * WHAT READS EACH TABLE TODAY (grep over apps/api/src, non-test files):
 *  - change_log: READ by sync — `sync/sync.repository.ts:findChangesAfterCursor`
 *      (`sequence > cursor`, tenant-scoped) and
 *      `sync/sync.repository.ts:findExistingChangeLogEntry`, which dedupes the
 *      `schema_snapshot` change row emitted by `sync.service.ts:
 *      ensureSchemaSnapshotChange`. It is the replay/tombstone feed for offline
 *      clients, so it is the most consequential table here: a client whose stored
 *      cursor falls below the prune floor silently never receives the gap, and the
 *      pull payload carries no "you fell behind, resync" signal. Hence the long
 *      floor and large keepLatest below. Written by
 *      `commands.repository.ts:insertChangeLogEntries`.
 *  - audit_log: NO READER ANYWHERE. Non-test hits for `auditLog` are exactly the
 *      table definition plus two insert sites (`commands.repository.ts:
 *      insertAuditEntries`, `commands/engine.ts:512`). No controller, no admin
 *      surface, no raw SQL read. So no read path can break — but it is the
 *      compliance record, and `audit_log.commandId -> processed_commands.id
 *      ON DELETE CASCADE` (migration 0003) means pruning the ledger destroys it
 *      indirectly. That is why ledger pruning carries an audit-child guard.
 *  - processed_commands: READ by the idempotency lookup `commands.repository.ts:
 *      findById` — the replay guard the command engine depends on — and referenced
 *      by `change_log.commandId` (set null), `audit_log.commandId` (cascade) and
 *      `webhook_outbox.command_id` (set null). See LEDGER_REPLAY_WINDOW below.
 *  - schema_snapshots: READ by `collections/schema-snapshots.repository.ts:
 *      findLatestSnapshot` (highest `schema_version` per tenant), used by
 *      `sync.service.ts:pullSyncChanges` and `collections.service.ts`. Only the
 *      LATEST row is load-bearing; older versions are already materialised into
 *      change_log payloads.
 *
 * LEDGER_REPLAY_WINDOW (why `processed_commands` defaults to OFF):
 * A prune floor must exceed the longest realistic delay between a command being
 * queued and being replayed. Measured in this repo:
 *  - `apps/admin/src/features/sync/local-db.ts` keeps queued commands in the
 *    IndexedDB `commandQueue` table (`[tenantSlug+status]` index). Nothing prunes
 *    it by age: `listPendingCommandsInScope` in `sync-engine.ts` returns every
 *    `pending` row oldest-first with NO createdAt filter, and the only deletes are
 *    a manual conflict resolution (`features/sync/components/conflict-resolver.tsx:119`)
 *    and `offline-http-queue.ts:98` after a successful replay.
 *  - On a retryable error a row is put BACK to `pending` (`sync-engine.ts:407`)
 *    and retried on the next cycle indefinitely.
 *  - Sync push stamps each command with a stable `idempotencyKey`
 *    (`buildPushIdempotencyKey`) specifically so a lost response can be replayed.
 * Consequence: the client-side replay window is UNBOUNDED — a laptop left offline
 * for months replays the same keys when it returns. Nothing server-side bounds it
 * either. No age policy can be proven safe, and deleting a terminal row re-opens
 * double execution for any later replay. So the mechanism is implemented and
 * tested but DISABLED by default, and enabling it needs BOTH `enabled: true` and a
 * per-call `allowLedgerPrune`, with the age floor clamped to
 * `PROCESSED_COMMANDS_MIN_MAX_AGE_DAYS`. That residual decision belongs to the
 * owner; it is not solved here.
 */

export type AppendOnlyTable =
  | 'change_log'
  | 'audit_log'
  | 'processed_commands'
  | 'schema_snapshots'

export const APPEND_ONLY_TABLES = [
  'change_log',
  'audit_log',
  'processed_commands',
  'schema_snapshots',
] as const satisfies readonly AppendOnlyTable[]

/** One keep-N / max-age policy per table. */
export interface AppendOnlyRetentionPolicy {
  /** When false the table is never pruned, regardless of age. */
  enabled: boolean
  /** Rows strictly older than this are eligible (0 disables the age rule). */
  maxAgeDays: number
  /** Number of newest rows per tenant that are protected, unconditionally. */
  keepLatest: number
}

/**
 * Ledger rows can never be younger than this at prune time, even for an operator
 * who explicitly opts in. Sized far above every retry window in the repo (the
 * webhook outbox retries within hours; nothing schedules a command replay days
 * out) while still being finite: turning this on means accepting that a replay of
 * a key older than a year re-executes. Kept as an exported constant so the
 * accepted risk is visible in code rather than buried in config.
 */
export const PROCESSED_COMMANDS_MIN_MAX_AGE_DAYS = 365

/**
 * Ids passed to one DELETE statement.
 *
 * D1 binds one parameter per id and a Worker invocation has statement/subrequest
 * budgets, so deletes must be chunked rather than issued as one unbounded
 * `inArray`. 100 is the bound this repo already settled on for
 * `entriesRepository.findByIds`; it stays far under SQLite's variable limit and
 * leaves room for the rest of each WHERE clause. Callers may go smaller, never
 * larger (`rowsPerBatch` is clamped to this).
 */
export const APPEND_ONLY_DELETE_BATCH_SIZE = 100
/** Rows one (table, tenant) pass may delete before it stops and reports `truncated`. */
export const APPEND_ONLY_MAX_ROWS_PER_RUN = 2000

/**
 * Conservative defaults. `enabled` is true only where no read path depends on the
 * row; the idempotency ledger ships DISABLED.
 *
 * These numbers are a starting point handed to the owner, not a proven-safe
 * policy: the change_log floor must exceed the oldest live sync cursor on any
 * offline device, and the audit/ledger floors must exceed any compliance
 * retention obligation. Neither bound is knowable from this repo alone.
 */
export const APPEND_ONLY_RETENTION_DEFAULTS: Readonly<
  Record<AppendOnlyTable, AppendOnlyRetentionPolicy>
> = {
  // Sync feed. Long floor + large keep-N because an offline client's cursor is the
  // dependency and nothing detects a client that fell behind.
  change_log: { enabled: true, maxAgeDays: 90, keepLatest: 5000 },
  // Compliance record with no reader today; the floor is a retention obligation.
  audit_log: { enabled: true, maxAgeDays: 365, keepLatest: 1000 },
  // Idempotency ledger — see LEDGER_REPLAY_WINDOW. Off by default.
  processed_commands: {
    enabled: false,
    maxAgeDays: PROCESSED_COMMANDS_MIN_MAX_AGE_DAYS,
    keepLatest: 5000,
  },
  // Only the latest row per tenant is read; keep a deep margin anyway.
  schema_snapshots: { enabled: true, maxAgeDays: 365, keepLatest: 10 },
}

/** Structured outcome for one table, mirroring `RetentionResult`'s shape. */
export interface AppendOnlyRetentionResult {
  table: AppendOnlyTable
  tenantId: string
  dryRun: boolean
  /** Whether the effective policy allowed deletion at all. */
  enabled: boolean
  /** Rows deleted (dry-run: rows that WOULD be deleted). */
  deleted: number
  /** Rows inspected during this run. */
  scanned: number
  /** Keep-N boundary; rows at or newer than this are protected. */
  boundary: string | number | null
  /** Age cutoff used, ISO 8601. */
  cutoff: string | null
  /** DELETE statements issued (0 for a dry run, which issues none). */
  batches: number
  /** True when the run stopped on a budget with work possibly remaining. */
  truncated: boolean
  /** Up to `previewLimit` ids removed (or marked for removal), for auditing. */
  sampleDeletedIds: string[]
  /** Ids deliberately held back by a protection rule. */
  protectedIds: string[]
  reason: string
  /**
   * Lane μ2: true when the keep-N boundary read FAILED (outage / permission), as opposed to
   * the tenant legitimately holding fewer rows than `keepLatest`. Both prune nothing, but only
   * this one means the next run may find work. Optional so existing consumers are unaffected.
   */
  boundaryUnresolved?: boolean
}

export interface AppendOnlyRetentionOptions {
  /** REQUIRED. Every select and every delete is scoped to this tenant. */
  tenantId: string
  /** Tables to prune (default: all four). */
  tables?: readonly AppendOnlyTable[]
  /** Per-table policy overrides. */
  config?: Partial<Record<AppendOnlyTable, Partial<AppendOnlyRetentionPolicy>>>
  /** Evaluate and report, delete nothing. */
  dryRun?: boolean
  /**
   * Second, per-call gate for `processed_commands`. The policy default is already
   * off; this exists so a caller cannot delete ledger rows by accident while
   * turning the other three tables on.
   */
  allowLedgerPrune?: boolean
  /** Ids per DELETE statement; clamped to APPEND_ONLY_DELETE_BATCH_SIZE. */
  rowsPerBatch?: number
  maxRowsPerRun?: number
  /** Ids returned in `sampleDeletedIds` per table. */
  previewLimit?: number
  /** Injectable clock, for deterministic tests. */
  now?: Date
}

/** Options after clamping — what the per-table prunes are guaranteed to see. */
type ResolvedOptions = AppendOnlyRetentionOptions & {
  tenantId: string
  dryRun: boolean
  previewLimit: number
  rowsPerBatch: number
  maxRowsPerRun: number
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) return fallback
  return Math.min(Math.floor(value), max)
}

function resolvePolicy(
  table: AppendOnlyTable,
  options: Pick<AppendOnlyRetentionOptions, 'config'>
): AppendOnlyRetentionPolicy {
  const override = options.config?.[table]
  const policy = { ...APPEND_ONLY_RETENTION_DEFAULTS[table], ...override }
  policy.keepLatest = Math.max(1, Math.floor(policy.keepLatest) || 1)
  policy.maxAgeDays = Math.max(0, Math.floor(policy.maxAgeDays) || 0)
  if (table === 'processed_commands') {
    // Fail closed: even an explicit `enabled: true` cannot shrink the replay floor
    // below the accepted bound.
    policy.maxAgeDays = Math.max(PROCESSED_COMMANDS_MIN_MAX_AGE_DAYS, policy.maxAgeDays)
  }
  return policy
}

function cutoffIso(policy: AppendOnlyRetentionPolicy, now: Date): string | null {
  if (policy.maxAgeDays <= 0) return null
  return new Date(now.getTime() - policy.maxAgeDays * 24 * 60 * 60 * 1000).toISOString()
}

function chunk(items: string[], size: number): string[][] {
  const out: string[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * Read the keep-N boundary: the age/version value of the `keepLatest`-th newest
 * row for this tenant. Returns null when it cannot be identified (the tenant
 * holds fewer rows than `keepLatest`, or the read failed) — callers then prune
 * NOTHING. Same posture as `resolveProtectedIds` in retention.service.ts: an
 * unidentifiable protected row must never widen the prunable set.
 *
 * Lane μ2: the two null causes used to be collapsed in the returned value, so a D1
 * outage was indistinguishable from "this tenant simply has few rows" — the same
 * asymmetry defect as `enforceRetention`. The reason text admitted both; that is
 * honest but not machine-separable. Callers now also get `boundaryUnresolved`,
 * true only when the READ failed, and `version_retention_inconclusive_total`
 * counts it per table.
 */
async function readBoundary(
  build: () => Promise<unknown>,
  key: string,
  keepLatest: number,
  onUnresolved?: () => void
): Promise<string | number | null> {
  try {
    const rows = (await build()) as Array<Record<string, unknown>> | undefined
    if (!Array.isArray(rows) || rows.length === 0) return null
    const value = rows[0]?.[key]
    return typeof value === 'string' || typeof value === 'number' ? value : null
  } catch (error) {
    onUnresolved?.()
    logger.warn('append_only_retention_boundary_unresolved', {
      key,
      keepLatest,
      error: error instanceof Error ? error.message : String(error),
      reason: 'keep-N boundary could not be read; pruning nothing (fail closed)',
    })
    return null
  }
}

/**
 * Shared dry-run + bounded-chunk driver.
 *
 * A dry run issues NO delete and answers with one COUNT over the identical
 * predicate plus a bounded sample page, so a preview can never drift from the
 * enforcement path and cannot spin re-reading a page it never shrinks.
 *
 * A real run pages by "ids still matching", deleting each page so the next read
 * makes progress; ids a protection rule held back are added to an exclusion set
 * so they are neither re-read nor deleted. The run stops on `maxRowsPerRun`, on an
 * oversized exclusion set, or when a page comes back empty.
 */
interface BoundPruneApi {
  /** Rows matching the eligible predicate right now. */
  count: () => Promise<number>
  /** Oldest-matching ids, capped at `limit`, for the preview sample. */
  preview: (limit: number) => Promise<string[]>
  /** Oldest-matching ids, excluding previously blocked ones, capped at the batch size. */
  page: (exclude: string[], limit: number) => Promise<string[]>
  /** DELETE carrying the tenant + eligibility predicates and the id chunk. */
  remove: (ids: string[]) => Promise<void>
  /** Ids a protection rule withheld from this page. */
  protect?: (ids: string[]) => Promise<string[]>
}

const MAX_EXCLUDED_IDS = 500

async function runBoundPrune(
  options: ResolvedOptions,
  result: AppendOnlyRetentionResult,
  api: BoundPruneApi
): Promise<void> {
  if (options.dryRun) {
    const total = await api.count()
    result.deleted = total
    result.scanned = total
    result.truncated = total > options.maxRowsPerRun
    result.sampleDeletedIds = await api.preview(options.previewLimit)
    result.reason = `DRY RUN: ${total} row(s) eligible (${total > options.maxRowsPerRun ? `exceeds the ${options.maxRowsPerRun}-row per-run budget; a real run would need several passes` : 'within one run budget'}).`
    return
  }

  let budget = options.maxRowsPerRun
  const excluded: string[] = []
  for (;;) {
    const ids = await api.page(excluded, options.rowsPerBatch)
    if (ids.length === 0) break
    result.scanned += ids.length

    const blocked = api.protect ? await api.protect(ids) : []
    if (blocked.length > 0) {
      result.protectedIds.push(...blocked.slice(0, options.previewLimit))
      for (const id of blocked) if (!excluded.includes(id)) excluded.push(id)
    }
    const prunable = ids.filter((id) => !blocked.includes(id))
    if (prunable.length === 0) {
      if (excluded.length >= MAX_EXCLUDED_IDS) {
        result.truncated = true
        break
      }
      continue
    }

    for (const idsChunk of chunk(prunable, options.rowsPerBatch)) {
      await api.remove(idsChunk)
      result.batches += 1
    }
    for (const id of prunable) {
      if (result.sampleDeletedIds.length < options.previewLimit) result.sampleDeletedIds.push(id)
    }
    result.deleted += prunable.length
    budget -= prunable.length
    if (budget <= 0) {
      const remaining = await api.count()
      if (remaining > 0) result.truncated = true
      break
    }
  }
}

function blankResult(
  table: AppendOnlyTable,
  options: AppendOnlyRetentionOptions,
  policy: AppendOnlyRetentionPolicy,
  cutoff: string | null
): AppendOnlyRetentionResult {
  return {
    table,
    tenantId: options.tenantId,
    dryRun: options.dryRun === true,
    enabled: policy.enabled,
    deleted: 0,
    scanned: 0,
    boundary: null,
    cutoff,
    batches: 0,
    truncated: false,
    sampleDeletedIds: [],
    protectedIds: [],
    reason: '',
  }
}

/* ------------------------------------------------------------------ *
 * change_log — sync replay feed, cursor = `sequence`
 * ------------------------------------------------------------------ */

async function pruneChangeLog(
  db: Database,
  options: ResolvedOptions,
  policy: AppendOnlyRetentionPolicy,
  cutoff: string | null
): Promise<AppendOnlyRetentionResult> {
  const result = blankResult('change_log', options, policy, cutoff)
  if (!cutoff) return { ...result, reason: 'Age policy disabled (maxAgeDays=0) — nothing pruned.' }

  const tenantScope = eq(changeLog.tenantScope, options.tenantId)
  let boundaryReadFailed = false
  const boundary = await readBoundary(
    () =>
      db
        .select({ sequence: changeLog.sequence })
        .from(changeLog)
        .where(tenantScope)
        .orderBy(desc(changeLog.sequence))
        .limit(1)
        .offset(policy.keepLatest - 1),
    'sequence',
    policy.keepLatest,
    () => (boundaryReadFailed = true)
  )
  if (boundary === null) {
    return {
      ...result,
      boundaryUnresolved: boundaryReadFailed || undefined,
      reason: boundaryReadFailed
        ? `Boundary read FAILED for change_log (keepLatest=${policy.keepLatest}) — pruning nothing (fail closed; the sync tip is protected). The tenant row count is unknown, so this is NOT an empty-tenant result.`
        : `Fewer than keepLatest=${policy.keepLatest} rows for this tenant — nothing to prune (the sync tip is protected).`,
    }
  }
  result.boundary = boundary
  // sequence is an INTEGER column: readBoundary is schema-agnostic, so narrow here.
  const boundarySequence = Number(boundary)

  const eligible = and(
    tenantScope,
    lt(changeLog.timestamp, cutoff),
    lt(changeLog.sequence, boundarySequence)
  )

  await runBoundPrune(options, result, {
    count: async () => {
      const rows = (await db
        .select({ n: sql<number>`count(*)` })
        .from(changeLog)
        .where(eligible)) as Array<{ n: number | string }>
      return Number(rows[0]?.n ?? 0)
    },
    preview: async (limit) => {
      const rows = (await db
        .select({ sequence: changeLog.sequence })
        .from(changeLog)
        .where(eligible)
        .orderBy(asc(changeLog.sequence))
        .limit(limit)) as Array<{ sequence: number }>
      return rows.map((r) => `change_log:${r.sequence}`)
    },
    page: async (exclude, limit) => {
      const rows = (await db
        .select({ sequence: changeLog.sequence })
        .from(changeLog)
        .where(exclude.length ? and(eligible, notInArrayIds(changeLog.sequence, sequenceOf(exclude))) : eligible)
        .orderBy(asc(changeLog.sequence))
        .limit(limit)) as Array<{ sequence: number }>
      return rows.map((r) => `change_log:${r.sequence}`)
    },
    remove: async (ids) => {
      await db
        .delete(changeLog)
        .where(
          and(
            tenantScope,
            lt(changeLog.timestamp, cutoff),
            lt(changeLog.sequence, boundarySequence),
            inArray(changeLog.sequence, sequenceOf(ids))
          )
        )
    },
  })

  result.reason = `${options.dryRun ? 'Would delete' : 'Deleted'} ${result.deleted} change_log row(s) older than ${cutoff} and below sequence ${boundary} (tenant ${options.tenantId}). Pruning above a live client cursor is silent data loss for that client: the pull response has no resync signal.`
  return result
}

/** `['change_log:12']` -> `[12]` (change_log ids are its sequence numbers). */
function sequenceOf(ids: string[]): number[] {
  return ids.map((id) => Number(id.replace(/^change_log:/, ''))).filter((n) => Number.isFinite(n))
}
function bareIds(prefix: string, ids: string[]): string[] {
  return ids.map((id) => id.replace(new RegExp(`^${prefix}:`), ''))
}
/* ------------------------------------------------------------------ *
 * audit_log — no tenant column; attribution is via the parent command
 * ------------------------------------------------------------------ */

/**
 * Tenant attribution for audit_log. An audit row whose parent command is missing,
 * null, or belongs to another tenant is NEVER deletable, because the run cannot
 * prove whose trail it is. The predicate sits inside the DELETE itself, so even a
 * wrong id list cannot widen the blast radius.
 */
function tenantAttribution(tenantId: string) {
  return sql`${auditLog.commandId} IN (${sql`SELECT ${processedCommands.id} FROM ${processedCommands} WHERE ${and(
    eq(processedCommands.tenantScope, tenantId),
    ne(processedCommands.status, 'pending')
  )}`})`
}

async function pruneAuditLog(
  db: Database,
  options: ResolvedOptions,
  policy: AppendOnlyRetentionPolicy,
  cutoff: string | null
): Promise<AppendOnlyRetentionResult> {
  const result = blankResult('audit_log', options, policy, cutoff)
  if (!cutoff) return { ...result, reason: 'Age policy disabled (maxAgeDays=0) — nothing pruned.' }

  let boundaryReadFailed = false
  const boundary = await readBoundary(
    () =>
      db
        .select({ timestamp: auditLog.timestamp })
        .from(auditLog)
        .innerJoin(processedCommands, eq(auditLog.commandId, processedCommands.id))
        .where(and(eq(processedCommands.tenantScope, options.tenantId), sql`${auditLog.commandId} IS NOT NULL`))
        .orderBy(desc(auditLog.timestamp))
        .limit(1)
        .offset(policy.keepLatest - 1),
    'timestamp',
    policy.keepLatest,
    () => (boundaryReadFailed = true)
  )
  if (boundary === null) {
    return {
      ...result,
      reason: boundaryReadFailed
        ? `Boundary read FAILED for audit_log (keepLatest=${policy.keepLatest}) — pruning nothing (fail closed). The attributable row count is unknown, so this is NOT an empty-tenant result.`
        : `Fewer than keepLatest=${policy.keepLatest} attributable audit rows for this tenant — nothing to prune.`,
      boundaryUnresolved: boundaryReadFailed || undefined,
    }
  }
  result.boundary = boundary
  const boundaryTs = String(boundary)
  const idOf = (v: string) => bareIds('audit_log', [v])[0] ?? v

  const eligible = and(
    tenantAttribution(options.tenantId),
    lt(auditLog.timestamp, cutoff),
    lt(auditLog.timestamp, boundaryTs)
  )

  await runBoundPrune(options, result, {
    count: async () => {
      const rows = (await db
        .select({ n: sql<number>`count(*)` })
        .from(auditLog)
        .where(eligible)) as Array<{ n: number | string }>
      return Number(rows[0]?.n ?? 0)
    },
    preview: async (limit) => {
      const rows = (await db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(eligible)
        .orderBy(asc(auditLog.timestamp))
        .limit(limit)) as Array<{ id: string }>
      return rows.map((r) => `audit_log:${r.id}`)
    },
    page: async (exclude, limit) => {
      const rows = (await db
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          exclude.length
            ? and(eligible, notInArrayIds(auditLog.id, bareIds('audit_log', exclude)))
            : eligible
        )
        .orderBy(asc(auditLog.timestamp))
        .limit(limit)) as Array<{ id: string }>
      return rows.map((r) => `audit_log:${r.id}`)
    },
    remove: async (ids) => {
      await db
        .delete(auditLog)
        .where(and(tenantAttribution(options.tenantId), inArray(auditLog.id, ids.map(idOf))))
    },
  })

  result.reason = `${options.dryRun ? 'Would delete' : 'Deleted'} ${result.deleted} audit_log row(s) older than ${cutoff} for tenant ${options.tenantId}. Attribution is indirect (no tenant column): rows without an in-tenant parent command are never touched.`
  return result
}

/** `col NOT IN (...)`, empty-safe (Drizzle's notInArray has no empty-list form). */
function notInArrayIds(col: SQLWrapper, values: Array<string | number>) {
  if (values.length === 0) return sql`1 = 1`
  return sql`${col} NOT IN (${sql.join(values.map((v) => sql`${v}`), sql`, `)})`
}

/* ------------------------------------------------------------------ *
 * processed_commands — the idempotency ledger
 * ------------------------------------------------------------------ */

async function pruneProcessedCommands(
  db: Database,
  options: ResolvedOptions,
  policy: AppendOnlyRetentionPolicy,
  cutoff: string | null
): Promise<AppendOnlyRetentionResult> {
  const result = blankResult('processed_commands', options, policy, cutoff)

  if (!options.allowLedgerPrune) {
    return {
      ...result,
      enabled: false,
      reason:
        'DISABLED by policy: processed_commands is the idempotency ledger and the admin offline queue has no age bound, so a replay can arrive after any finite prune window. Pass allowLedgerPrune + enabled:true to prune, which accepts that risk.',
    }
  }
  if (!cutoff) return { ...result, reason: 'Age policy disabled (maxAgeDays=0) — nothing pruned.' }

  const auditPolicy = resolvePolicy('audit_log', options)
  const auditCutoff = cutoffIso(auditPolicy, new Date(options.now ?? Date.now()))
  const terminal = ne(processedCommands.status, 'pending')
  const tenantScope = eq(processedCommands.tenantScope, options.tenantId)

  let boundaryReadFailed = false
  const boundary = await readBoundary(
    () =>
      db
        .select({ executedAt: processedCommands.executedAt })
        .from(processedCommands)
        .where(and(tenantScope, terminal))
        .orderBy(desc(processedCommands.executedAt))
        .limit(1)
        .offset(policy.keepLatest - 1),
    'executedAt',
    policy.keepLatest,
    () => (boundaryReadFailed = true)
  )
  if (boundary === null) {
    return {
      ...result,
      reason: boundaryReadFailed
        ? `Boundary read FAILED for processed_commands (keepLatest=${policy.keepLatest}) — pruning nothing (fail closed). The terminal row count is unknown, so this is NOT an empty-tenant result.`
        : `Fewer than keepLatest=${policy.keepLatest} terminal ledger rows for this tenant — nothing to prune.`,
      boundaryUnresolved: boundaryReadFailed || undefined,
    }
  }
  result.boundary = boundary
  const boundaryTs = String(boundary)

  const eligible = and(
    tenantScope,
    terminal,
    lt(processedCommands.executedAt, cutoff),
    lt(processedCommands.executedAt, boundaryTs)
  )

  await runBoundPrune(options, result, {
    count: async () => {
      const rows = (await db
        .select({ n: sql<number>`count(*)` })
        .from(processedCommands)
        .where(eligible)) as Array<{ n: number | string }>
      return Number(rows[0]?.n ?? 0)
    },
    preview: async (limit) => {
      const rows = (await db
        .select({ id: processedCommands.id })
        .from(processedCommands)
        .where(eligible)
        .orderBy(asc(processedCommands.executedAt))
        .limit(limit)) as Array<{ id: string }>
      return rows.map((r) => `processed_commands:${r.id}`)
    },
    page: async (exclude, limit) => {
      const rows = (await db
        .select({ id: processedCommands.id })
        .from(processedCommands)
        .where(
          exclude.length
            ? and(eligible, notInArrayIds(processedCommands.id, bareIds('processed_commands', exclude)))
            : eligible
        )
        .orderBy(asc(processedCommands.executedAt))
        .limit(limit)) as Array<{ id: string }>
      return rows.map((r) => `processed_commands:${r.id}`)
    },
    // Child guard: pruning a ledger row CASCADE-deletes its audit_log rows
    // (migration 0003). Refuse to prune a parent whose children are still inside
    // the audit_log retention window, because that policy says keep them.
    protect: async (ids) => {
      if (!auditCutoff) return []
      const children = (await db
        .select({ commandId: auditLog.commandId })
        .from(auditLog)
        .where(
          and(inArray(auditLog.commandId, bareIds('processed_commands', ids)), gt(auditLog.timestamp, auditCutoff))
        )) as Array<{ commandId: string }>
      const guarded = new Set((children ?? []).map((c) => `processed_commands:${c.commandId}`))
      return ids.filter((id) => guarded.has(id))
    },
    remove: async (ids) => {
      await db
        .delete(processedCommands)
        .where(and(tenantScope, terminal, inArray(processedCommands.id, bareIds('processed_commands', ids))))
    },
  })

  result.reason = `${options.dryRun ? 'Would delete' : 'Deleted'} ${result.deleted} terminal processed_commands row(s) older than ${cutoff} for tenant ${options.tenantId}. REPLAY RISK ACCEPTED by the caller: replaying a pruned idempotency key re-executes the command, and any audit_log children cascade-delete with it.`
  return result
}

/* ------------------------------------------------------------------ *
 * schema_snapshots
 * ------------------------------------------------------------------ */

async function pruneSchemaSnapshots(
  db: Database,
  options: ResolvedOptions,
  policy: AppendOnlyRetentionPolicy,
  cutoff: string | null
): Promise<AppendOnlyRetentionResult> {
  const result = blankResult('schema_snapshots', options, policy, cutoff)
  if (!cutoff) return { ...result, reason: 'Age policy disabled (maxAgeDays=0) — nothing pruned.' }

  const tenantScope = eq(schemaSnapshots.tenantId, options.tenantId)
  let boundaryReadFailed = false
  const boundary = await readBoundary(
    () =>
      db
        .select({ schemaVersion: schemaSnapshots.schemaVersion })
        .from(schemaSnapshots)
        .where(tenantScope)
        .orderBy(desc(schemaSnapshots.schemaVersion))
        .limit(1)
        .offset(policy.keepLatest - 1),
    'schemaVersion',
    policy.keepLatest,
    () => (boundaryReadFailed = true)
  )
  if (boundary === null) {
    return {
      ...result,
      reason: boundaryReadFailed
        ? `Boundary read FAILED for schema_snapshots (keepLatest=${policy.keepLatest}) — pruning nothing (fail closed). The snapshot count is unknown, so this is NOT an empty-tenant result.`
        : `Fewer than keepLatest=${policy.keepLatest} snapshots for this tenant — nothing to prune (findLatestSnapshot must keep resolving).`,
      boundaryUnresolved: boundaryReadFailed || undefined,
    }
  }
  result.boundary = boundary
  const boundaryVersion = Number(boundary)

  const eligible = and(
    tenantScope,
    lt(schemaSnapshots.createdAt, cutoff),
    lt(schemaSnapshots.schemaVersion, boundaryVersion)
  )

  await runBoundPrune(options, result, {
    count: async () => {
      const rows = (await db
        .select({ n: sql<number>`count(*)` })
        .from(schemaSnapshots)
        .where(eligible)) as Array<{ n: number | string }>
      return Number(rows[0]?.n ?? 0)
    },
    preview: async (limit) => {
      const rows = (await db
        .select({ id: schemaSnapshots.id })
        .from(schemaSnapshots)
        .where(eligible)
        .orderBy(asc(schemaSnapshots.createdAt))
        .limit(limit)) as Array<{ id: string }>
      return rows.map((r) => `schema_snapshots:${r.id}`)
    },
    page: async (exclude, limit) => {
      const rows = (await db
        .select({ id: schemaSnapshots.id })
        .from(schemaSnapshots)
        .where(
          exclude.length
            ? and(eligible, notInArrayIds(schemaSnapshots.id, bareIds('schema_snapshots', exclude)))
            : eligible
        )
        .orderBy(asc(schemaSnapshots.createdAt))
        .limit(limit)) as Array<{ id: string }>
      return rows.map((r) => `schema_snapshots:${r.id}`)
    },
    remove: async (ids) => {
      await db
        .delete(schemaSnapshots)
        .where(
          and(
            tenantScope,
            lt(schemaSnapshots.schemaVersion, boundaryVersion),
            inArray(schemaSnapshots.id, bareIds('schema_snapshots', ids))
          )
        )
    },
  })

  result.reason = `${options.dryRun ? 'Would delete' : 'Deleted'} ${result.deleted} schema_snapshots row(s) older than ${cutoff} and below schema_version ${boundary} for tenant ${options.tenantId}.`
  return result
}

/**
 * Prune the append-only tables for ONE tenant.
 *
 * Tenant isolation is structural, not advisory: `tenantId` is required (an empty
 * value prunes nothing rather than pruning everything), every SELECT and every
 * DELETE carries the tenant predicate, and `audit_log` — which has no tenant
 * column — is attributed through its parent command row, so orphan or
 * cross-tenant audit rows are never deletable.
 *
 * Intended trigger: a periodic sweep (the worker already has `worker.scheduled` ->
 * `sweepFns` in main.ts). This module is not registered there yet; see the lane
 * report for that follow-up.
 *
 * @param db - Database connection
 * @param opts - See `AppendOnlyRetentionOptions`
 */
export async function pruneAppendOnlyTables(
  db: Database,
  opts: AppendOnlyRetentionOptions
): Promise<AppendOnlyRetentionResult[]> {
  const tables = opts.tables?.length ? opts.tables : APPEND_ONLY_TABLES
  const tenantId = typeof opts.tenantId === 'string' ? opts.tenantId.trim() : ''
  if (!tenantId) {
    // Never fall back to an unscoped prune: that would be a cross-tenant delete.
    logger.error('append_only_retention_missing_tenant', {
      reason: 'tenantId is required; refusing to prune without a tenant scope',
    })
    return tables.map((table) => ({
      ...blankResult(table, { ...opts, tenantId: '' }, APPEND_ONLY_RETENTION_DEFAULTS[table], null),
      enabled: false,
      reason: 'TENANT_REQUIRED — pruning nothing (fail closed).',
    }))
  }

  if (typeof (db as unknown as { select?: unknown }).select !== 'function' ||
      typeof (db as unknown as { delete?: unknown }).delete !== 'function') {
    return tables.map((table) => ({
      ...blankResult(table, { ...opts, tenantId }, APPEND_ONLY_RETENTION_DEFAULTS[table], null),
      enabled: false,
      reason: 'Driver does not support select/delete — pruning nothing (fail closed).',
    }))
  }

  const options: ResolvedOptions = {
    ...opts,
    tenantId,
    dryRun: opts.dryRun === true,
    previewLimit: clampInt(opts.previewLimit, 20, 0, 200),
    // Callers may ask for a SMALLER batch, never a bigger one.
    rowsPerBatch: clampInt(opts.rowsPerBatch, APPEND_ONLY_DELETE_BATCH_SIZE, 1, APPEND_ONLY_DELETE_BATCH_SIZE),
    maxRowsPerRun: clampInt(opts.maxRowsPerRun, APPEND_ONLY_MAX_ROWS_PER_RUN, 1, 50_000),
  }
  const now = opts.now ? new Date(opts.now) : new Date()
  const results: AppendOnlyRetentionResult[] = []

  for (const table of tables) {
    const policy = resolvePolicy(table, options)
    const cutoff = cutoffIso(policy, now)
    let result: AppendOnlyRetentionResult
    if (!policy.enabled) {
      result = {
        ...blankResult(table, options, policy, cutoff),
        reason: 'DISABLED by policy — nothing pruned.',
      }
    } else {
      try {
        if (table === 'change_log') result = await pruneChangeLog(db, options, policy, cutoff)
        else if (table === 'audit_log') result = await pruneAuditLog(db, options, policy, cutoff)
        else if (table === 'processed_commands')
          result = await pruneProcessedCommands(db, options, policy, cutoff)
        else result = await pruneSchemaSnapshots(db, options, policy, cutoff)
      } catch (error) {
        // A prune failure must never take down a sweep or leave the caller
        // guessing; report it in the structured result and move on.
        logger.error('append_only_retention_failed', {
          table,
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        })
        result = {
          ...blankResult(table, options, policy, cutoff),
          reason: `Prune failed: ${error instanceof Error ? error.message : String(error)} — nothing confirmed deleted (fail closed).`,
        }
      }
    }
    logger.info('append_only_retention_pass', {
      table,
      tenantId,
      dryRun: options.dryRun,
      enabled: result.enabled,
      deleted: result.deleted,
      protected: result.protectedIds.length,
      truncated: result.truncated,
      batches: result.batches,
    })
    results.push(result)
  }

  return results
}

/**
 * Dry-run sibling: what WOULD be removed, with nothing deleted and no DELETE
 * statement issued. Shares the eligibility predicate with the real prune.
 */
export async function previewAppendOnlyRetention(
  db: Database,
  opts: Omit<AppendOnlyRetentionOptions, 'dryRun'>
): Promise<AppendOnlyRetentionResult[]> {
  return pruneAppendOnlyTables(db, { ...opts, dryRun: true })
}

/**
 * Explicit, default-off operation for ABANDONED pending ledger reservations.
 *
 * A `pending` row whose executor died keeps the idempotency key reserved: a later
 * replay sees `pending` and answers CONCURRENT_REQUEST forever. Clearing it changes
 * what a concurrent replay observes, so it is deliberately NOT part of age-based
 * retention — it needs its own caller, its own age floor and its own opt-in,
 * because R6-D's mutual exclusion makes the presence/absence of a pending row
 * load-bearing. Nothing in this repo calls it.
 */
export async function clearStalePendingLedger(
  db: Database,
  opts: { tenantId: string; olderThanMinutes: number; limit?: number; dryRun?: boolean }
): Promise<{ deleted: number; sampleIds: string[]; reason: string }> {
  const tenantId = typeof opts.tenantId === 'string' ? opts.tenantId.trim() : ''
  if (!tenantId) return { deleted: 0, sampleIds: [], reason: 'TENANT_REQUIRED (fail closed).' }
  if (!Number.isFinite(opts.olderThanMinutes) || opts.olderThanMinutes < 60) {
    return {
      deleted: 0,
      sampleIds: [],
      reason: 'olderThanMinutes must be >= 60: a live in-flight command must not be released.',
    }
  }
  const cutoff = new Date(Date.now() - opts.olderThanMinutes * 60_000).toISOString()
  const limit = clampInt(opts.limit, APPEND_ONLY_DELETE_BATCH_SIZE, 1, APPEND_ONLY_DELETE_BATCH_SIZE)
  const rows = (await db
    .select({ id: processedCommands.id })
    .from(processedCommands)
    .where(
      and(
        eq(processedCommands.tenantScope, tenantId),
        eq(processedCommands.status, 'pending'),
        lt(processedCommands.executedAt, cutoff)
      )
    )
    .orderBy(asc(processedCommands.executedAt))
    .limit(limit)) as Array<{ id: string }>
  const ids = Array.isArray(rows) ? rows.map((r) => r.id) : []
  if (ids.length === 0) return { deleted: 0, sampleIds: [], reason: 'No stale pending reservations.' }
  if (opts.dryRun) {
    return { deleted: ids.length, sampleIds: ids, reason: `Would clear ${ids.length} stale pending reservation(s) (dry run, nothing deleted).` }
  }
  await db
    .delete(processedCommands)
    .where(
      and(
        eq(processedCommands.tenantScope, tenantId),
        eq(processedCommands.status, 'pending'),
        inArray(processedCommands.id, ids)
      )
    )
  logger.warn('append_only_retention_pending_cleared', { tenantId, cleared: ids.length })
  return { deleted: ids.length, sampleIds: ids, reason: `Cleared ${ids.length} stale pending reservation(s).` }
}
