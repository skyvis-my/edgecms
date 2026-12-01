import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/**
 * Schedule intents table — durable intent log for publish/unpublish
 * scheduler (Durable Object) notifications.
 *
 * The schedule/cancel command handlers commit the entry update first, then
 * record an intent here and notify the DO. If the DO call is lost (crash,
 * timeout, deferred-work drop), the row stays open (pending/cancelled) and
 * the sweeper (see schedule-intents.repository sweepScheduleIntents,
 * triggered via POST /api/admin/system/sweep-schedules) reconciles the DO
 * queue against entry timestamps:
 * - pending: entry still carries the timestamp → re-notify the DO.
 * - cancelled: entry timestamps cleared → re-issue the DO cancel
 *   (prevents phantom publish after a lost cancel).
 * - done: reconciled, or stale (entry deleted/rescheduled elsewhere).
 *
 * One row per (entry, transition): a reschedule overwrites the previous
 * intent, so the sweeper never acts on superseded timestamps.
 */
export const scheduleIntents = sqliteTable(
  'schedule_intents',
  {
    id: text('id').primaryKey(),
    // LOGICAL reference to entries.id only — there is NO foreign key in the
    // deployed schema. `0031_schedule_intents.sql:4` creates the column as plain
    // `"entry_id" TEXT NOT NULL` with no REFERENCES clause, and D1 runs with
    // `foreign_keys = ON`, so the constraint genuinely does not exist: an insert
    // of a dangling entry_id is accepted by the database. (This declaration
    // previously claimed `onDelete: 'no action'`; nothing in src/** relied on it.)
    // The FK was left out deliberately, not by omission: this table is the intent
    // log described above, which must survive entry hard-delete so the sweeper can
    // still re-issue a lost DO cancel. A RESTRICT/NO ACTION FK would make
    // entries.repository.deleteById throw once an open intent exists; a CASCADE one
    // would silently delete the intent and hand the sweeper nothing to reconcile.
    // Enforcement is therefore application-level only —
    // schedule-intents.repository.ts filters by tenant scope and tolerates stale
    // rows (status 'done') rather than relying on the DB. Do not re-add
    // `.references()` here without landing a migration that adds the REFERENCES
    // clause; migration-drift.test.ts fails in both directions.
    entryId: text('entry_id').notNull(),
    /** 'publish' or 'unpublish'. */
    transitionType: text('transition_type').notNull(),
    /** ISO 8601 timestamp the DO should fire at (null for cancel intents). */
    scheduledAt: text('scheduled_at'),
    tenantScope: text('tenant_scope').notNull().default('global'),
    /** 'pending' | 'cancelled' | 'done'. */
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
    // 0038_queue_hot_path_indexes.sql — claimPending ORDER BY created_at.
    index('schedule_intents_status_created_idx').on(table.status, table.createdAt),
  ]
)
