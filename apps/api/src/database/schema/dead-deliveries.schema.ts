import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * Dead-letter deliveries — durable record of queue messages that exhausted
 * retries (created by 0034_dead_deliveries.sql).
 *
 * The jobs layer writes here via raw SQL with exactly these columns.
 * payload is plain TEXT (the raw serialized message body); created_at is
 * INTEGER epoch millis, unlike the ISO-text timestamps used elsewhere.
 */
export const deadDeliveries = sqliteTable(
  'dead_deliveries',
  {
    id: text('id').primaryKey().notNull(),
    /** Queue name the message failed on (e.g. webhook delivery queue). */
    queue: text('queue').notNull(),
    /** Raw serialized message payload. */
    payload: text('payload').notNull(),
    /** Last error message (nullable). */
    error: text('error'),
    /** Number of delivery attempts made before dead-lettering (nullable). */
    attempts: integer('attempts'),
    /** Epoch milliseconds when the message was dead-lettered. */
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    index('dead_deliveries_queue_created_idx').on(table.queue, table.createdAt),
  ]
)