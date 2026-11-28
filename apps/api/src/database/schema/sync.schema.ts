import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { processedCommands } from './commands.schema'

export const changeLog = sqliteTable(
  'change_log',
  {
    sequence: integer('sequence', { mode: 'number' }).primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    entityType: text('entityType').notNull(),
    entityId: text('entityId').notNull(),
    commandId: text('commandId').references(() => processedCommands.id, { onDelete: 'set null' }),
    changeType: text('changeType').notNull(),
    tenantScope: text('tenantScope'),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    timestamp: text('timestamp').notNull(),
  },
  (table) => [
    index('change_log_entity_idx').on(table.entityType, table.entityId),
    index('change_log_tenant_scope_sequence_idx').on(table.tenantScope, table.sequence),
    index('change_log_command_id_idx').on(table.commandId),
  ]
)
