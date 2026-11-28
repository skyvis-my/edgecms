import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const scheduleIntents = sqliteTable(
  'schedule_intents',
  {
    id: text('id').primaryKey(),
    entryId: text('entry_id').notNull(),
    transitionType: text('transition_type').notNull(),
    scheduledAt: text('scheduled_at'),
    tenantScope: text('tenant_scope').notNull().default('global'),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('schedule_intents_entry_transition_unique').on(
      table.entryId,
      table.transitionType
    ),
    index('schedule_intents_status_next_attempt_idx').on(table.status, table.nextAttemptAt),
  ]
)
