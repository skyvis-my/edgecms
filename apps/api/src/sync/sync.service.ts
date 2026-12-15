import { schemaSnapshotsRepository } from '@/collections/schema-snapshots.repository'
import type { CommandContext } from '@/commands/engine'
import type { WaitUntilContext } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/env'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { syncRepository } from './sync.repository'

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
  /**
   * Client-owned replay guard for this single command. Mirrors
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
   * Without it a replay is indistinguishable from a fresh execution — and a
   * replayed `failed` looks identical to a new failure, which is exactly what
   * makes a client push the same batch a third time. Never set for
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
  tenantScope?: string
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

async function ensureSchemaSnapshotChange(db: Database, tenantScope?: string): Promise<void> {
  const snapshotTenant = tenantScope ?? 'global'
  const snapshot = await schemaSnapshotsRepository.findLatestSnapshot(db, snapshotTenant)
  if (!snapshot) return

  const existing = await syncRepository.findExistingChangeLogEntry(db, {
    entityType: 'schema_snapshot',
    entityId: snapshot.id,
    tenantScope,
  })
  if (existing) return

  await syncRepository.insertChangeLogEntry(db, {
    id: crypto.randomUUID(),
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
}

/**
 * Per-envelope replay key.
 *
 * A command-level key wins because it survives the batch changing shape (a
 * client that drops one queued command from the front must not renumber every
 * later key and re-apply them). A batch-level `Idempotency-Key` header is
 * namespaced with the index so the 100 commands in one push stay 100 distinct
 * keys instead of colliding with each other. No key at all returns undefined,
 * which is exactly the pre-existing behaviour: the engine mints a random
 * commandId and does not dedup.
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

/**
 * Did the engine read back an EARLIER push's terminal outcome instead of running
 * the command?
 *
 * A fresh execution stamps `executedAt` with `new Date()` at completion
 * (engine.ts:1281), while `checkIdempotency` returns the ORIGINAL row's
 * `executedAt` (engine.ts:611/626/649). An `executedAt` earlier than the moment
 * this call started is therefore a stored outcome. A `CONCURRENT_REQUEST` is
 * excluded: its row is still `pending`, so nothing has reached a terminal
 * outcome and a client must not retire the command. Falling back to false on a
 * same-millisecond boundary or an unparseable stamp is the safe direction: the
 * mutation was deduped by the engine either way, only the label is conservative.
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

export async function executeSyncPushCommands(params: {
  commands: SyncPushInputCommand[]
  userId: string
  db: Database
  kv: KVNamespace
  syncChannel: string
  executeCommandFn: ExecuteCommandFn
  findEntryByIdFn?: FindEntryByIdFn
  /**
   * Worker env bindings. Required for CDN revalidation and the webhook
   * outbox relay to run for synced commands (engine reads ctx.env).
   */
  env?: Env
  /**
   * Ticket 42: request execution context so deferred work scheduled by
   * synced commands (RAG indexing/teardown, CDN purge) stays anchored to
   * the push request instead of detaching onto a bare promise.
   */
  executionCtx?: WaitUntilContext
  /** Tenant scope for tenant-scoped reads (conflict serverState lookups). */
  tenantScope?: string
  /**
   * W4-02: tenant the boundary resolved the actor's membership role FOR,
   * and that raw membership role. Forwarded onto every per-command
   * CommandContext; the engine applies the role only when it matches the
   * effective tenantScope, so a channel-derived scope can never inherit a
   * role resolved for a different tenant.
   */
  actorTenantId?: string
  actorTenantRole?: string
  /** Batch-level `Idempotency-Key` header, expanded to `<key>:<index>` per command. */
  batchIdempotencyKey?: string
}): Promise<SyncPushResult[]> {
  const { commands, userId, db, kv, syncChannel, executeCommandFn, env } = params
  const findEntryByIdFn = params.findEntryByIdFn ?? entriesRepository.findById
  // Never fall back to an unscoped read: 'global' channel means the
  // 'global' partition (the string itself), matching engine normalization.
  const tenantScope = params.tenantScope ?? syncChannel ?? 'global'

  const results: SyncPushResult[] = []

  for (const [index, command] of commands.entries()) {
    try {
      const idempotencyKey = resolveSyncPushIdempotencyKey({
        batchKey: params.batchIdempotencyKey,
        commandKey: command.idempotencyKey,
        index,
      })
      const enrichedCommand: CommandEnvelope = {
        type: command.type as CommandEnvelope['type'],
        payload: command.payload,
        actor: { userId, source: 'sync' },
        timestamp: command.timestamp ?? new Date().toISOString(),
        optimisticVersion: command.optimisticVersion,
        dryRun: command.dryRun,
        transactionId: command.transactionId,
        idempotencyKey,
      }

      const startedAt = new Date().toISOString()
      const result = await executeCommandFn(
        {
          db,
          actor: enrichedCommand.actor,
          kv,
          env,
          executionCtx: params.executionCtx,
          tenantScope,
          actorTenantId: params.actorTenantId,
          actorTenantRole: params.actorTenantRole,
          syncChannel,
        },
        enrichedCommand
      )
      const replayed = idempotencyKey
        ? isCachedOutcome(result.executedAt, startedAt, result.error?.code)
        : false
      const replayMark = replayed ? { replayed: true } : {}

      if (result.status === 'failed' && result.error?.code === 'VERSION_CONFLICT') {
        const entryId =
          typeof enrichedCommand.payload.entryId === 'string'
            ? enrichedCommand.payload.entryId
            : undefined

        const latestEntry = entryId ? await findEntryByIdFn(db, entryId, tenantScope) : undefined
        const conflictingFields = getConflictingFields(enrichedCommand.payload.data)

        results.push({
          index,
          ...replayMark,
          status: 'conflict',
          error: result.error,
          serverState: latestEntry
            ? {
                entry: latestEntry,
                version: latestEntry.version,
                conflictingFields,
              }
            : undefined,
        })
        continue
      }

      // A preview is not a failure. Before lane d5 the engine reported a
      // transaction preview as 'success'; now it terminates as 'dry_run', so
      // falling through to the failure branch would post `error: undefined`.
      if (result.status === 'dry_run') {
        results.push({
          index,
          ...replayMark,
          status: 'dry_run',
          data: result.data,
        })
        continue
      }

      if (result.status === 'success') {
        results.push({
          index,
          ...replayMark,
          status: 'success',
          data: result.data,
        })
        continue
      }

      results.push({
        index,
        ...replayMark,
        status: 'failed',
        error: result.error,
      })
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

function getConflictingFields(payloadData: unknown): string[] {
  if (!payloadData || typeof payloadData !== 'object' || Array.isArray(payloadData)) {
    return []
  }
  return Object.keys(payloadData as Record<string, unknown>)
}
