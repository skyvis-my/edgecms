import { schemaSnapshotsRepository } from '@/collections/schema-snapshots.repository'
import type { CommandContext } from '@/commands/engine'
import type { WaitUntilContext } from '@/commands/deferred-work'
import type { Env } from '@/env'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { syncRepository } from './sync.repository'
import { logger } from '@/observability/logger'

export const MAX_SYNC_PULL_LIMIT = 500

export type SyncPullChange = {
  sequence: number
  id: string
  entityType: string
  entityId: string
  commandId: string | null
  changeType: string
  payload: Record<string, unknown> | null
  timestamp: string
}

export type SyncPushInputCommand = {
  type: string
  payload: Record<string, unknown>
  timestamp?: string
  optimisticVersion?: number
  dryRun?: boolean
  transactionId?: string
  previewReceipt?: string
  /**
   * Client-owned replay guard for this single command (ticket 40). Mirrors
   * `commandEnvelope.idempotencyKey` so both push and POST /api/admin/commands
   * write the same shape of row into `processed_commands`.
   */
  idempotencyKey?: string
}

export type SyncPushResult = {
  index: number
  /** 'dry_run' = nothing was applied because the caller asked for a preview. */
  status: 'success' | 'conflict' | 'failed' | 'dry_run'
  /**
   * True when the command was NOT re-run: an earlier push already reached a
   * terminal outcome for this key and the engine returned that stored outcome.
   * Without it a replayed `failed` looks identical to a new failure, which is
   * what makes a client push the same batch a third time. Never set for
   * `CONCURRENT_REQUEST` (nothing is terminal yet) and never set when no key was
   * supplied.
   */
  replayed?: boolean
  data?: Record<string, unknown>
  serverState?: Record<string, unknown>
  error?: { code?: string; message?: string }
}

type ExecuteCommandFn = (ctx: CommandContext, envelope: CommandEnvelope) => Promise<CommandResult>

type FindEntryByIdFn = (
  db: Database,
  id: string,
  tenantId?: string
) => Promise<
  | {
      version: number
      [key: string]: unknown
    }
  | undefined
>

export function normalizeSyncPullLimit(limit: number | undefined): number {
  const raw = Number.isFinite(limit as number) ? Math.floor(limit as number) : 100
  return Math.min(Math.max(raw, 1), MAX_SYNC_PULL_LIMIT)
}

export function buildSyncPullPayload(changes: SyncPullChange[], cursor: number, limit: number) {
  const hasMore = changes.length > limit
  const returnedChanges = hasMore ? changes.slice(0, limit) : changes
  const lastChange = returnedChanges[returnedChanges.length - 1]
  const newCursor = lastChange?.sequence ?? cursor

  return {
    changes: returnedChanges,
    cursor: newCursor,
    hasMore,
  }
}

export async function pullSyncChanges(params: {
  db: Database
  cursor: number
  limit: number
  tenantScope?: string
  includeAllTenants?: boolean
}) {
  const { db, cursor, limit, tenantScope, includeAllTenants = false } = params
  if (!includeAllTenants) {
    await ensureSchemaSnapshotChange(db, tenantScope)
  }
  const changes = await syncRepository.findChangesAfterCursor(db, {
    cursor,
    limit,
    tenantScope,
    includeAllTenants,
  })

  return buildSyncPullPayload(
    changes.map((c) => ({
      sequence: c.sequence,
      id: c.id,
      entityType: c.entityType,
      entityId: c.entityId,
      commandId: c.commandId,
      changeType: c.changeType,
      payload: c.payload,
      timestamp: c.timestamp,
    })),
    cursor,
    limit
  )
}

// R41 PE-117: isolate-local probe memo. Every sync pull used to run the
// latest-snapshot lookup PLUS an existing-changelog probe (and a write
// attempt on cold pulls); in steady state the snapshot id is stable for
// long stretches, so memoize (tenantScope -> snapshotId, checkedAt) and
// skip the existing-check while the memo is fresh. A new snapshot id
// busts the memo immediately; the TTL only bounds how long a changelog
// row deleted out-of-band stays assumed-present.
const schemaSnapshotProbeCache = new Map<string, { snapshotId: string; checkedAt: number }>()
const SCHEMA_SNAPSHOT_PROBE_TTL_MS = 60_000

// PE-266: a transient seed failure must not fail the whole sync pull
// (previously every pull rethrew pre-query until the memo was set).
// The pull proceeds without the seed this round; memo stays unset so
// the next pull retries it.
async function ensureSchemaSnapshotChange(db: Database, tenantScope?: string): Promise<void> {
  try {
    await ensureSchemaSnapshotChangeInner(db, tenantScope)
  } catch (err) {
    logger.warn('schema_snapshot_seed_failed', {
      tenantScope: tenantScope ?? 'global',
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function ensureSchemaSnapshotChangeInner(db: Database, tenantScope?: string): Promise<void> {
  const snapshotTenant = tenantScope ?? 'global'
  const snapshotId = await schemaSnapshotsRepository.findLatestSnapshotId(db, snapshotTenant)
  if (!snapshotId) return

  const memoized = schemaSnapshotProbeCache.get(snapshotTenant)
  if (
    memoized &&
    memoized.snapshotId === snapshotId &&
    Date.now() - memoized.checkedAt < SCHEMA_SNAPSHOT_PROBE_TTL_MS
  ) {
    return
  }

  // Cold/stale path only (R42 PE-180): the changelog seed below needs the
  // full row; the hot memo path above stays id-only.
  const snapshot = await schemaSnapshotsRepository.findLatestSnapshot(db, snapshotTenant)
  if (!snapshot) return

  const existing = await syncRepository.findExistingChangeLogEntry(db, {
    entityType: 'schema_snapshot',
    entityId: snapshot.id,
    tenantScope,
  })
  if (existing) {
    schemaSnapshotProbeCache.set(snapshotTenant, { snapshotId: snapshot.id, checkedAt: Date.now() })
    return
  }

  // R40 PE-80: deterministic id makes concurrent cold pulls converge on
  // one changelog row (PK conflict on the loser) instead of duplicating
  // the snapshot change for every racing pull.
  try {
    await syncRepository.insertChangeLogEntry(db, {
      id: `schema_snapshot:${snapshot.id}`,
      entityType: 'schema_snapshot',
      entityId: snapshot.id,
      commandId: null,
      changeType: 'upsert',
      tenantScope: tenantScope ?? null,
      payload: {
        id: snapshot.id,
        tenantId: snapshot.tenantId,
        schemaVersion: snapshot.schemaVersion,
        payload: snapshot.payload,
        createdAt: snapshot.createdAt,
      },
      timestamp: new Date().toISOString(),
    })
  } catch (err) {
    const raced = await syncRepository.findExistingChangeLogEntry(db, {
      entityType: 'schema_snapshot',
      entityId: snapshot.id,
      tenantScope,
    })
    if (!raced) throw err
  }
  schemaSnapshotProbeCache.set(snapshotTenant, { snapshotId: snapshot.id, checkedAt: Date.now() })
}

/**
 * Did the engine read back an EARLIER push's terminal outcome instead of
 * running the command? (ticket 40, ported from MAIN)
 *
 * A fresh execution stamps `executedAt` with `new Date()` at completion,
 * while the idempotency replay returns the ORIGINAL row's `executedAt`. An
 * `executedAt` earlier than the moment this call started is therefore a
 * stored outcome. `CONCURRENT_REQUEST` is excluded: its row is still
 * `pending`, so nothing has reached a terminal outcome and a client must
 * not retire the command. Falling back to false on a same-millisecond
 * boundary or an unparseable stamp is the safe direction: the mutation was
 * deduped by the engine either way, only the label is conservative.
 */
function isCachedOutcome(
  executedAt: string | undefined,
  startedAt: string,
  errorCode: string | undefined
): boolean {
  if (errorCode === 'CONCURRENT_REQUEST') return false
  if (!executedAt) return false
  const executedMs = Date.parse(executedAt)
  const startedMs = Date.parse(startedAt)
  if (!Number.isFinite(executedMs) || !Number.isFinite(startedMs)) return false
  return executedMs < startedMs
}

/**
 * R19 P2-24 (MAIN parity): a command-level key wins; otherwise the
 * batch `Idempotency-Key` header expands to `<key>:<index>` so the
 * commands in one push stay distinct keys. No key at all returns
 * undefined — the engine mints a random commandId and does not dedup.
 */
export function resolveSyncPushIdempotencyKey(params: {
  batchKey?: string
  commandKey?: string
  index: number
}): string | undefined {
  const commandKey = params.commandKey?.trim()
  if (commandKey) return commandKey
  const batchKey = params.batchKey?.trim()
  return batchKey ? `${batchKey}:${params.index}` : undefined
}

export async function executeSyncPushCommands(params: {
  commands: SyncPushInputCommand[]
  userId: string
  db: Database
  kv: KVNamespace
  syncChannel: string
  executeCommandFn: ExecuteCommandFn
  /**
   * W4-02: tenant the boundary resolved the actor's membership role FOR,
   * and that raw membership role. Forwarded onto every per-command
   * CommandContext (as its tenantScope); the engine applies the role only
   * when it matches the scope, so a role can never be presented as
   * authority in a different tenant than it was resolved for.
   */
  actorTenantId?: string
  actorTenantRole?: string
  findEntryByIdFn?: FindEntryByIdFn  /** R11 P1-3/P2-24 (MAIN parity): worker env for CDN/webhook effects. */
  env?: Env
  /** Batch-level `Idempotency-Key` header, expanded to `<key>:<index>` per command. */
  batchIdempotencyKey?: string
  /** Request execution context anchoring deferred work (changelog) to the push request. */
  executionCtx?: WaitUntilContext

}): Promise<SyncPushResult[]> {
  const { commands, userId, db, kv, syncChannel, executeCommandFn } = params
  const findEntryByIdFn = params.findEntryByIdFn ?? entriesRepository.findById

  const results: SyncPushResult[] = []

  for (const [index, command] of commands.entries()) {
    try {
      const idempotencyKey = resolveSyncPushIdempotencyKey({
        batchKey: params.batchIdempotencyKey,
        commandKey: command.idempotencyKey,
        index,
      })
      const enrichedCommand = toCommandEnvelope(command, userId, idempotencyKey)
      const startedAt = new Date().toISOString()
      const result = await executeCommandFn(
        {
          db,
          actor: enrichedCommand.actor,
          kv,
          env: params.env,
          executionCtx: params.executionCtx,
          tenantScope: params.actorTenantId,
          actorTenantId: params.actorTenantId,
          actorTenantRole: params.actorTenantRole,
          syncChannel,
        },
        enrichedCommand
      )
      const replayed = idempotencyKey
        ? isCachedOutcome(result.executedAt, startedAt, result.error?.code)
        : false
      results.push(
        await classifyPushResult(index, result, {
          db,
          enrichedCommand,
          findEntryByIdFn,
          replayed,
          tenantScope: params.actorTenantId ?? syncChannel,
        })
      )
    } catch (error) {
      results.push({
        index,
        status: 'failed',
        error: {
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : 'Unknown error',
        },
      })
    }
  }

  return results
}


/** R29 P3 (A31): receipt replays via sync fold tx sub sources to 'ai'
 *  (controller parity) — engine compares subs before receipt verify. */
function foldSyncTransactionSources(
  type: string,
  payload: Record<string, unknown>,
  previewReceipt?: string
): Record<string, unknown> {
  if (!previewReceipt || type !== 'transaction') return payload
  const commands = payload.commands
  if (!Array.isArray(commands)) return payload
  return {
    ...payload,
    commands: commands.map((sub) => {
      if (!sub || typeof sub !== 'object') return sub
      const actor = (sub as { actor?: unknown }).actor
      if (!actor || typeof actor !== 'object') return sub
      return { ...sub, actor: { ...actor, source: 'sync' } }
    }),
  }
}

function toCommandEnvelope(command: SyncPushInputCommand, userId: string, idempotencyKey?: string): CommandEnvelope {
  return {
    type: command.type as CommandEnvelope['type'],
    payload: foldSyncTransactionSources(command.type, command.payload, command.previewReceipt),
    actor: { userId, source: 'sync' },
    timestamp: command.timestamp ?? new Date().toISOString(),
    optimisticVersion: command.optimisticVersion,
    dryRun: command.dryRun,
    transactionId: command.transactionId,
    // R27 P3: carry the staged preview receipt (see MAIN sync.service).
    previewReceipt: command.previewReceipt,
    idempotencyKey: idempotencyKey ?? command.idempotencyKey,
  }
}

async function classifyPushResult(
  index: number,
  result: Awaited<ReturnType<ExecuteCommandFn>>,
  ctx: {
    db: Database
    enrichedCommand: CommandEnvelope
    findEntryByIdFn: FindEntryByIdFn
    replayed: boolean
    tenantScope?: string
  }
): Promise<SyncPushResult> {
  const replayMark = ctx.replayed ? { replayed: true } : {}
  if (result.status === 'failed' && result.error?.code === 'VERSION_CONFLICT') {
    const entryId =
      typeof ctx.enrichedCommand.payload.entryId === 'string'
        ? ctx.enrichedCommand.payload.entryId
        : undefined

    const latestEntry = entryId ? await ctx.findEntryByIdFn(ctx.db, entryId, ctx.tenantScope) : undefined

    return {
      index,
      ...replayMark,
      status: 'conflict',
      error: result.error,
      serverState: latestEntry
        ? {
            entry: latestEntry,
            version: latestEntry.version,
            conflictingFields: getConflictingFields(ctx.enrichedCommand.payload.data),
          }
        : undefined,
    }
  }

  // A preview is not a failure (MAIN parity): the engine terminates
  // transaction previews as 'dry_run'; falling through would post it failed.
  if (result.status === 'dry_run') {
    return { index, ...replayMark, status: 'dry_run', data: result.data }
  }

  if (result.status === 'success') {
    return { index, ...replayMark, status: 'success', data: result.data }
  }

  return { index, ...replayMark, status: 'failed', error: result.error }
}

function getConflictingFields(payloadData: unknown): string[] {
  if (!payloadData || typeof payloadData !== 'object' || Array.isArray(payloadData)) {
    return []
  }
  return Object.keys(payloadData as Record<string, unknown>)
}
