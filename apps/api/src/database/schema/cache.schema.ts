import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const cacheTags = sqliteTable(
  'cache_tags',
  {
    id: text('id').primaryKey(),
    tag: text('tag').notNull(),
    snapshotKey: text('snapshotKey').notNull(),
    createdAt: text('createdAt').notNull(),
  },
  (table) => [
    index('cache_tags_tag_snapshot_idx').on(table.tag, table.snapshotKey),
    index('cache_tags_snapshot_key_idx').on(table.snapshotKey),
    index('cache_tags_created_at_idx').on(table.createdAt),
  ]
)
