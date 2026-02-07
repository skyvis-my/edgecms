import { extractCacheTagsFromCommand, invalidateByTags } from '@/cache/invalidation.service'
import type { Database } from '@/database/db'
import { auditLog, changeLog, processedCommands } from '@/database/schema'
import type { Env } from '@/main'
import { incrementMetric } from '@/observability/metrics'
import type { CommandEnvelope, CommandResult } from '@/shared/schemas/commands'
import { publishSyncEvent } from '@/sync/sync-events'
import { type EventType, eventBus } from '@/webhooks/event-bus'
import { computeDiff } from './diff.service'
import {
  handleBulkUpdate,
  handleCreateEntry,
  handleDeleteEntry,
  handleUpdateEntry,
  handleUpdateSingleton,
} from './handlers/entry-handlers'
import { handlePublishNow, handleUnpublishNow } from './handlers/publishing-handlers'
import { handleLinkRelation, handleUnlinkRelation } from './handlers/relation-handlers'
import {
  handleCancelSchedule,
  handleSchedulePublish,
  handleScheduleUnpublish,
} from './handlers/scheduling-handlers'

// ============================================================================
// Types
// ============================================================================

/**
 * Context passed to every command handler.
 *
 * Provides the database connection, actor identity, and optional KV namespace
 * for cache invalidation. KV is optional to support testing without KV bindings.
 */
export type CommandContext = {
  db: Database
  actor: { userId: string; source: string }
  kv?: KVNamespace
  env?: Env
  syncChannel?: string
}

/**
 * A single audit entry describing one entity-level change.
 */
export type AuditEntry = {
  entityType: string
  entityId: string
  action: string
  changes?: Record<string, unknown>
}

/**
 * The return shape of every command handler.
 */
export type CommandHandlerResult = {
  success: boolean
  data?: Record<string, unknown>
  error?: { code: string; message: string }
  auditEntries?: AuditEntry[]
}

/**
 * A command handler function signature.
 *
 * Handlers receive the execution context, the command-specific payload,
 * and an optional optimistic version for concurrency control.
 */
export type CommandHandler = (
  ctx: CommandContext,
  payload: Record<string, unknown>,
  optimisticVersion?: number
) => Promise<CommandHandlerResult>

// ============================================================================
// Handler Registry
// ============================================================================

/**
 * Map of command type discriminants to their handler functions.
 *
 * The 'transaction' type is handled separately by the engine itself,
 * so it does not appear in this registry.
 */
const handlers: Record<string, CommandHandler> = {
  createEntry: handleCreateEntry,
  updateEntry: handleUpdateEntry,
  deleteEntry: handleDeleteEntry,
  bulkUpdate: handleBulkUpdate,
  updateSingleton: handleUpdateSingleton,
  linkRelation: handleLinkRelation,
  unlinkRelation: handleUnlinkRelation,
  publishNow: handlePublishNow,
  unpublishNow: handleUnpublishNow,
  schedulePublish: handleSchedulePublish,
  scheduleUnpublish: handleScheduleUnpublish,
  cancelSchedule: handleCancelSchedule,
}

/**
 * Map command types to webhook event types.
 *
 * Returns the corresponding webhook event type for a given command type.
 * Commands that don't trigger events (e.g., transaction) return null.
 */
function mapCommandToEvent(commandType: string): EventType | null {
  const mapping: Record<string, EventType | null> = {
    createEntry: 'entry.created',
    updateEntry: 'entry.updated',
    deleteEntry: 'entry.deleted',
    publishNow: 'entry.published',
    unpublishNow: 'entry.unpublished',
    bulkUpdate: 'entry.bulk_updated',
    linkRelation: 'relation.linked',
    unlinkRelation: 'relation.unlinked',
    schedulePublish: 'entry.scheduled',
    scheduleUnpublish: 'entry.scheduled',
    cancelSchedule: null,
    transaction: null,
    updateSingleton: 'entry.updated', // Singletons are entries
  }

  return mapping[commandType] ?? null
}

// ============================================================================
// Engine Core
// ============================================================================

/**
 * Record a processed command and its audit entries in D1.
 *
 * Inserts the command record into processed_commands and each audit entry
 * into the audit_log table.
 */
async function recordCommand(
  db: Database,
  commandId: string,
  envelope: CommandEnvelope,
  status: 'success' | 'failed' | 'dry_run',
  tenantScope: string | null,
  result?: Record<string, unknown> | null,
  auditEntries?: AuditEntry[]
): Promise<void> {
  const now = new Date().toISOString()

  await db.insert(processedCommands).values({
    id: commandId,
    commandType: envelope.type,
    payload: envelope.payload,
    actor: envelope.actor,
    result: result ?? null,
    status,
    tenantScope,
    executedAt: now,
  })

  if (auditEntries && auditEntries.length > 0) {
    await db.insert(auditLog).values(
      auditEntries.map((entry) => ({
        id: crypto.randomUUID(),
        commandId,
        entityType: entry.entityType,
        entityId: entry.entityId,
        action: entry.action,
        changes: entry.changes ?? null,
        timestamp: now,
      }))
    )
  }
}

/**
 * Record change log entries for successful command execution.
 *
 * Called after successful command execution (non-dry-run) to populate the
 * change_log table for cursor-based sync. Each audit entry from the command
 * handler is converted into a change log entry that clients can pull.
 */
async function recordChangeLog(
  db: Database,
  commandId: string,
  auditEntries: AuditEntry[],
  tenantScope: string | null
): Promise<void> {
  if (auditEntries.length === 0) return

  const now = new Date().toISOString()

  await db.insert(changeLog).values(
    auditEntries.map((entry) => ({
      id: crypto.randomUUID(),
      entityType: entry.entityType,
      entityId: entry.entityId,
      commandId,
      changeType: entry.action,
      tenantScope,
      payload: entry.changes ?? null,
      timestamp: now,
    }))
  )
}

/**
 * Execute a single (non-transaction) command.
 *
 * 1. Checks for dry-run mode and computes diff if enabled
 * 2. Otherwise looks up the handler by command type
 * 3. Invokes the handler with context and payload
 * 4. Records the command and audit entries in D1
 * 5. Returns a structured CommandResult
 */
async function executeSingleCommand(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const commandId = crypto.randomUUID()
  const tenantScope = ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
  const handler = handlers[envelope.type]

  if (!handler) {
    const errorResult: CommandResult = {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: {
        code: 'UNKNOWN_COMMAND',
        message: `No handler registered for command type '${envelope.type}'`,
      },
      executedAt: new Date().toISOString(),
    }

    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: errorResult.error,
    })
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

    return errorResult
  }

  // Dry-run pathway: compute diff without executing mutations
  if (envelope.dryRun) {
    try {
      const diff = await computeDiff(ctx, envelope.type, envelope.payload)

      // Record the dry-run command
      await recordCommand(ctx.db, commandId, envelope, 'dry_run', tenantScope, {
        diff: diff as unknown as Record<string, unknown>,
      })
      incrementMetric('command_runs_total', { type: envelope.type, status: 'dry_run' })

      return {
        commandId,
        type: envelope.type,
        status: 'dry_run',
        diff: diff as unknown as Record<string, unknown>[],
        executedAt: new Date().toISOString(),
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
      return {
        commandId,
        type: envelope.type,
        status: 'failed',
        error: { code: 'DRY_RUN_ERROR', message },
        executedAt: new Date().toISOString(),
      }
    }
  }

  // Normal execution pathway
  try {
    const handlerResult = await handler(ctx, envelope.payload, envelope.optimisticVersion)

    if (handlerResult.success) {
      await recordCommand(
        ctx.db,
        commandId,
        envelope,
        'success',
        tenantScope,
        handlerResult.data,
        handlerResult.auditEntries
      )

      // Post-execution: Record change log entries for sync
      if (handlerResult.auditEntries && handlerResult.auditEntries.length > 0) {
        try {
          await recordChangeLog(ctx.db, commandId, handlerResult.auditEntries, tenantScope)
          publishSyncEvent(
            {
              type: 'change',
              timestamp: new Date().toISOString(),
            },
            ctx.syncChannel
          )
        } catch (err) {
          // Change log recording failures should not block command success
          console.error(
            'Change log recording failed (non-blocking):',
            err instanceof Error ? err.message : err
          )
        }
      }

      // Post-execution: Invalidate affected cache snapshots (if KV is available)
      if (ctx.kv) {
        try {
          const cacheTags = await extractCacheTagsFromCommand(
            ctx.db,
            envelope.type,
            envelope.payload
          )
          if (cacheTags.length > 0) {
            const { invalidatedKeys } = await invalidateByTags(ctx.db, ctx.kv, cacheTags)
            if (invalidatedKeys.length > 0) {
              console.log(
                `Cache invalidation: ${invalidatedKeys.length} snapshot(s) invalidated for tags: ${cacheTags.join(', ')}`
              )
            }
          }
        } catch (err) {
          // Cache invalidation failures should not block command success
          console.error(
            'Cache invalidation failed (non-blocking):',
            err instanceof Error ? err.message : err
          )
        }
      }

      // Post-execution: Emit webhook event (non-blocking)
      try {
        const eventType = mapCommandToEvent(envelope.type)
        if (eventType) {
          const eventMetadata: {
            commandId: string
            actor: typeof envelope.actor
            syncChannel?: string
          } = {
            commandId,
            actor: envelope.actor,
          }
          if (ctx.syncChannel && ctx.syncChannel !== 'global') {
            eventMetadata.syncChannel = ctx.syncChannel
          }
          await eventBus.emit(eventType, {
            before: null, // TODO: capture before-state for updates
            after: handlerResult.data,
            metadata: eventMetadata,
          })
        }
      } catch (err) {
        // Event emission failures should not block command success
        console.error(
          'Webhook event emission failed (non-blocking):',
          err instanceof Error ? err.message : err
        )
      }

      incrementMetric('command_runs_total', { type: envelope.type, status: 'success' })
      return {
        commandId,
        type: envelope.type,
        status: 'success',
        data: handlerResult.data,
        executedAt: new Date().toISOString(),
      }
    }

    // Handler returned failure
    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: handlerResult.error,
    })
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

    return {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: handlerResult.error,
      executedAt: new Date().toISOString(),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    const errorResult: CommandResult = {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: { code: 'INTERNAL_ERROR', message },
      executedAt: new Date().toISOString(),
    }

    try {
      await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
        error: errorResult.error,
      })
    } catch {
      // If recording fails (e.g. DB issue), still return the error to the caller
    }
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

    return errorResult
  }
}

/**
 * Handle a transaction command — executes multiple commands sequentially.
 *
 * **D1 limitation:** Cloudflare D1 does not support traditional SQL transactions
 * with full rollback. Commands execute sequentially and their results are recorded
 * individually. If any command fails, subsequent commands are skipped and the
 * transaction is marked as failed. Completed sub-commands are NOT rolled back.
 *
 * For use cases requiring true atomicity, consider using D1 batch operations
 * at the repository level instead.
 */
async function handleTransaction(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const transactionId = crypto.randomUUID()
  const payload = envelope.payload as { commands?: CommandEnvelope[] }

  if (!payload.commands || !Array.isArray(payload.commands)) {
    return {
      commandId: transactionId,
      type: 'transaction',
      status: 'failed',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Transaction payload must contain a "commands" array',
      },
      executedAt: new Date().toISOString(),
    }
  }

  const subResults: CommandResult[] = []
  let allSucceeded = true

  for (const subEnvelope of payload.commands) {
    // Attach the transaction ID to each sub-command
    const enrichedEnvelope: CommandEnvelope = {
      ...subEnvelope,
      transactionId,
    }

    const result = await executeSingleCommand(ctx, enrichedEnvelope)
    subResults.push(result)

    if (result.status === 'failed') {
      allSucceeded = false
      break // Stop executing remaining commands on first failure
    }
  }

  const status = allSucceeded ? 'success' : 'failed'

  // Record the transaction itself as a processed command
  const tenantScope = ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
  await recordCommand(
    ctx.db,
    transactionId,
    envelope,
    status as 'success' | 'failed',
    tenantScope,
    {
      subResults: subResults as unknown as Record<string, unknown>[],
      totalCommands: payload.commands.length,
      completedCommands: subResults.filter((r) => r.status === 'success').length,
      failedCommands: subResults.filter((r) => r.status === 'failed').length,
    }
  )

  return {
    commandId: transactionId,
    type: 'transaction',
    status: status as 'success' | 'failed',
    data: {
      subResults: subResults as unknown as Record<string, unknown>[],
      totalCommands: payload.commands.length,
      completedCommands: subResults.filter((r) => r.status === 'success').length,
      failedCommands: subResults.filter((r) => r.status === 'failed').length,
    },
    error: allSucceeded
      ? undefined
      : {
          code: 'TRANSACTION_FAILED',
          message: `Transaction failed: ${subResults.filter((r) => r.status === 'failed').length} command(s) failed. Note: D1 does not support rollback — completed sub-commands were persisted.`,
        },
    executedAt: new Date().toISOString(),
  }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Execute a command through the command engine.
 *
 * This is the main entry point for all CMS mutations. It:
 * 1. Routes transaction commands to the transaction handler
 * 2. Routes all other commands to their registered handlers
 * 3. Records execution results and audit entries in D1
 * 4. Returns a structured CommandResult
 *
 * @param ctx - Database connection and actor identity
 * @param envelope - The validated command envelope
 * @returns A CommandResult describing the outcome
 */
export async function executeCommand(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  if (envelope.type === 'transaction') {
    return handleTransaction(ctx, envelope)
  }

  return executeSingleCommand(ctx, envelope)
}
