import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const usageDaily = sqliteTable(
  'usage_daily',
  {
    tenantId: text('tenant_id').notNull(),
    day: text('day').notNull(),
    metric: text('metric').notNull(),
    detail: text('detail').notNull().default(''),
    value: integer('value').notNull().default(0),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.day, table.metric, table.detail] })]
)
