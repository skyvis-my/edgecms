import { and, eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { auditLog, changeLog, processedCommands } from '@/database/schema'
import { logger } from '@/observability/logger'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

type AuditEntry = {
  entityType: string
  entityId: string
  action: string
  changes?: Record<string, unknown>
}

export const commandsRepository = {
  /**
   * Look up a processed command. When the caller has a tenant scope the
   * predicate must carry it: `id` alone is a caller-supplied idempotency key,
   * so an unscoped read would hand back another tenant's stored result and
   * command metadata. A null/undefined scope means the global namespace, whose
   * ids carry no tenant prefix and therefore cannot collide with a scoped row.
   */
  async findById(db: Database, commandId: string, tenantScope?: string | null) {
    const rows = await db
      .select()
      .from(processedCommands)
      .where(
        tenantScope
          ? and(eq(processedCommands.id, commandId), eq(processedCommands.tenantScope, tenantScope))
          : eq(processedCommands.id, commandId)
      )
      .limit(1)
    return rows[0] ?? null
  },

  async insertProcessedCommand(params: {
    db: Database
    commandId: string
    envelope: CommandEnvelope
    status: 'success' | 'failed' | 'dry_run' | 'pending'
    tenantScope: string | null
    result?: Record<string, unknown> | null
    executedAt: string
  }) {
    const { db, commandId, envelope, status, tenantScope, result, executedAt } = params

    const insertBuilder = db.insert(processedCommands).values({
      id: commandId,
      commandType: envelope.type,
      payload: envelope.payload,
      actor: envelope.actor,
      result: result ?? null,
      status,
      tenantScope,
      executedAt,
    })

    if (typeof (insertBuilder as unknown as { onConflictDoUpdate?: unknown }).onConflictDoUpdate === 'function') {
      // Pending->terminal guard: only allow overwriting a 'pending' reservation.
      // Drizzle sqlite onConflictDoUpdate has no WHERE support, so enforce in code:
      // never overwrite a terminal (success/failed/dry_run) outcome with another terminal state.
      // A failed lookup is NOT evidence of absence: treating it as null here would
      // let ON CONFLICT DO UPDATE replace a recorded success with the retry's
      // outcome, so the one invariant the ledger keeps under a duplicate execution
      // survives by skipping the write instead.
      let existing: { status: string } | null | undefined
      try {
        existing = await this.findById(db, commandId, tenantScope)
      } catch (error) {
        logger.error('processed_command_lookup_failed_keeping_ledger', {
          commandId,
          attemptedStatus: status,
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (existing && existing.status !== 'pending' && status !== existing.status) {
        // Keep the first terminal outcome (idempotent replay returns it via checkIdempotency).
        return
      }
      await (insertBuilder as unknown as { onConflictDoUpdate: (args: unknown) => Promise<unknown> }).onConflictDoUpdate({
        target: processedCommands.id,
        set: {
          status,
          result: result ?? null,
          executedAt,
        },
      })
    } else {
      await insertBuilder
    }
  },

  async insertAuditEntries(params: {
    db: Database
    commandId: string
    entries: AuditEntry[]
    timestamp: string
  }) {
    const { db, commandId, entries, timestamp } = params
    if (entries.length === 0) return

    await db.insert(auditLog).values(
      entries.map((entry) => ({
        id: crypto.randomUUID(),
        commandId,
        entityType: entry.entityType,
        entityId: entry.entityId,
        action: entry.action,
        changes: entry.changes ?? null,
        timestamp,
      }))
    )
  },

  async insertChangeLogEntries(params: {
    db: Database
    commandId: string | null
    entries: AuditEntry[]
    tenantScope: string | null
    timestamp: string
  }) {
    const { db, commandId, entries, tenantScope, timestamp } = params
    if (entries.length === 0) return

    await db.insert(changeLog).values(
      entries.map((entry) => ({
        id: crypto.randomUUID(),
        entityType: entry.entityType,
        entityId: entry.entityId,
        commandId,
        changeType: entry.action,
        tenantScope,
        payload: entry.changes ?? null,
        timestamp,
      }))
    )
  },
}
