import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const webhooks = sqliteTable(
  'webhooks',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull().default('global'),
    url: text('url').notNull(),
    events: text('events', { mode: 'json' }).notNull().$type<string[]>(),
    secret: text('secret').notNull(),
    headers: text('headers', { mode: 'json' }).$type<Record<string, string>>(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    retryMaxRetries: integer('retry_max_retries').notNull().default(5),
    retryBackoff: text('retry_backoff').notNull().default('exponential'),
    retryTimeout: integer('retry_timeout').notNull().default(30),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('webhooks_tenant_enabled_idx').on(table.tenantId, table.enabled),
    index('webhooks_tenant_created_idx').on(table.tenantId, table.createdAt),
    index('webhooks_enabled_idx').on(table.enabled),
  ]
)

export const webhookDeliveries = sqliteTable(
  'webhook_deliveries',
  {
    id: text('id').primaryKey(),
    webhookId: text('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: text('payload', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastAttemptAt: text('last_attempt_at'),
    nextRetryAt: text('next_retry_at'),
    responseStatus: integer('response_status'),
    responseBody: text('response_body'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('webhook_deliveries_webhook_created_idx').on(table.webhookId, table.createdAt),
    index('webhook_deliveries_status_retry_idx').on(table.status, table.nextRetryAt),
    index('webhook_deliveries_event_id_idx').on(table.eventId),
    uniqueIndex('webhook_deliveries_event_webhook_unique').on(table.eventId, table.webhookId),
  ]
)

export const webhookOutbox = sqliteTable(
  'webhook_outbox',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id').notNull().unique(),
    eventType: text('event_type').notNull(),
    payload: text('payload', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
    tenantScope: text('tenant_scope').notNull().default('global'),
    commandId: text('command_id'),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: text('next_attempt_at'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('webhook_outbox_event_id_unique').on(table.eventId),
    index('webhook_outbox_status_next_attempt_idx').on(table.status, table.nextAttemptAt),
  ]
)
