import { schemaSnapshotsRepository } from '@/collections/schema-snapshots.repository'
import type { CommandContext } from '@/commands/engine'
import type { Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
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
   * Client-owned replay guard for this single command (ticket 40). Mirrors
   * `commandEnvelope.idempotencyKey` so both push and POST /api/admin/commands
   * write the same shape of row into `processed_commands`.
   */
  idempotencyKey?: string
}

export type SyncPushResult = {
  index: number
  status: 'success' | 'conflict' | 'failed'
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
  id: string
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
  findEntryByIdFn?: FindEntryByIdFn
}): Promise<SyncPushResult[]> {
  const { commands, userId, db, kv, syncChannel, executeCommandFn } = params
  const findEntryByIdFn = params.findEntryByIdFn ?? entriesRepository.findById

  const results: SyncPushResult[] = []

  for (const [index, command] of commands.entries()) {
    try {
      const enrichedCommand = toCommandEnvelope(command, userId)
      const startedAt = new Date().toISOString()
      const result = await executeCommandFn(
        {
          db,
          actor: enrichedCommand.actor,
          kv,
          tenantScope: params.actorTenantId,
          actorTenantId: params.actorTenantId,
          actorTenantRole: params.actorTenantRole,
          syncChannel,
        },
        enrichedCommand
      )
      const replayed = command.idempotencyKey
        ? isCachedOutcome(result.executedAt, startedAt, result.error?.code)
        : false
      results.push(
        await classifyPushResult(index, result, {
          db,
          enrichedCommand,
          findEntryByIdFn,
          replayed,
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

function toCommandEnvelope(command: SyncPushInputCommand, userId: string): CommandEnvelope {
  return {
    type: command.type as CommandEnvelope['type'],
    payload: command.payload,
    actor: { userId, source: 'sync' },
    timestamp: command.timestamp ?? new Date().toISOString(),
    optimisticVersion: command.optimisticVersion,
    dryRun: command.dryRun,
    transactionId: command.transactionId,
    idempotencyKey: command.idempotencyKey,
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
  }
): Promise<SyncPushResult> {
  const replayMark = ctx.replayed ? { replayed: true } : {}
  if (result.status === 'failed' && result.error?.code === 'VERSION_CONFLICT') {
    const entryId =
      typeof ctx.enrichedCommand.payload.entryId === 'string'
        ? ctx.enrichedCommand.payload.entryId
        : undefined

    const latestEntry = entryId ? await ctx.findEntryByIdFn(ctx.db, entryId) : undefined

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
