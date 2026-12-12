import { eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { auditLog, changeLog, processedCommands } from '@/database/schema'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

/**
 * audit_log has no reader anywhere, yet handlers stored the FULL entry row
 * in `changes` per command. Trim to identity fields at insert.
 */
export function trimAuditChanges(
  changes: Record<string, unknown> | undefined | null
): Record<string, unknown> | null {
  if (!changes || typeof changes !== 'object') return null
  const summary: Record<string, unknown> = {}
  for (const key of ['id', 'version', 'status', 'slug']) {
    if (changes[key] !== undefined) summary[key] = changes[key]
  }
  return Object.keys(summary).length > 0 ? summary : null
}

type AuditEntry = {
  entityType: string
  entityId: string
  action: string
  changes?: Record<string, unknown>
}

export const commandsRepository = {
  async findById(db: Database, commandId: string) {
    const rows = await db
      .select()
      .from(processedCommands)
      .where(eq(processedCommands.id, commandId))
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
      const existing = await this.findById(db, commandId).catch(() => null)
      if (existing && existing.status !== 'pending' && status !== existing.status) {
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
        changes: trimAuditChanges(entry.changes),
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
