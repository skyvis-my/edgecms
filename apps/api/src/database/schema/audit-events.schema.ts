import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const auditEvents = sqliteTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    scope: text('scope').notNull(),
    seq: integer('seq').notNull(),
    category: text('category').notNull(),
    action: text('action').notNull(),
    outcome: text('outcome').notNull(),
    actorId: text('actorId'),
    actorDigest: text('actorDigest'),
    actorSource: text('actorSource').notNull(),
    targetType: text('targetType'),
    targetId: text('targetId'),
    targetDigest: text('targetDigest'),
    metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    occurredAt: text('occurredAt').notNull(),
    prevHash: text('prevHash').notNull(),
    hash: text('hash').notNull(),
  },
  (table) => [
    uniqueIndex('audit_events_scope_seq_unique').on(table.scope, table.seq),
    index('audit_events_scope_occurred_idx').on(table.scope, table.occurredAt),
    index('audit_events_actor_idx').on(table.actorId),
    index('audit_events_target_idx').on(table.targetId),
  ]
)

export type AuditEventRow = typeof auditEvents.$inferSelect
