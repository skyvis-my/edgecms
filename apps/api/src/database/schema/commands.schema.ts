import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const processedCommands = sqliteTable('processed_commands', {
  id: text('id').primaryKey(),
  commandType: text('commandType').notNull(),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>(),
  actor: text('actor', { mode: 'json' }).$type<{ userId: string; source: string }>(),
  result: text('result', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  status: text('status').notNull(),
  tenantScope: text('tenantScope'),
  executedAt: text('executedAt').notNull(),
},
(table) => [
  index('processed_commands_tenant_executed_at_idx').on(table.tenantScope, table.executedAt),
])

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: text('id').primaryKey(),
    commandId: text('commandId')
      .notNull()
      .references(() => processedCommands.id, { onDelete: 'cascade' }),
    entityType: text('entityType').notNull(),
    entityId: text('entityId').notNull(),
    action: text('action').notNull(),
    changes: text('changes', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    timestamp: text('timestamp').notNull(),
  },
  (table) => [
    index('audit_log_entity_idx').on(table.entityType, table.entityId),
    index('audit_log_commandId_idx').on(table.commandId),
    index('audit_log_timestamp_idx').on(table.timestamp),
  ]
)
