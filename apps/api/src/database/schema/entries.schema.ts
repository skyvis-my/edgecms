import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'
import { collections } from './collections.schema'

export const entries = sqliteTable(
  'entries',
  {
    id: text('id').primaryKey(),
    collectionId: text('collectionId')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    status: text('status').notNull().default('draft'),
    data: text('data', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
    version: integer('version').notNull().default(1),
    createdAt: text('createdAt').notNull(),
    updatedAt: text('updatedAt').notNull(),
    publishAt: text('publish_at'),
    unpublishAt: text('unpublish_at'),
  },
  (table) => [
    uniqueIndex('entries_collection_slug_unique').on(table.collectionId, table.slug),
    index('entries_collection_created_at_idx').on(table.collectionId, table.createdAt),
    index('entries_collection_published_idx')
      .on(table.collectionId, table.createdAt)
      .where(sql`${table.status} = 'published'`),
    index('entries_collection_status_created_idx').on(
      table.collectionId,
      table.status,
      table.createdAt
    ),
    index('entries_collection_publish_idx').on(table.collectionId, table.publishAt),
    index('entries_collection_unpublish_idx').on(table.collectionId, table.unpublishAt),
    index('entries_collection_updated_idx').on(table.collectionId, table.updatedAt),
  ]
)

export const entryVersions = sqliteTable(
  'entry_versions',
  {
    id: text('id').primaryKey(),
    entryId: text('entryId')
      .notNull()
      .references(() => entries.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    data: text('data', { mode: 'json' }).$type<Record<string, unknown>>(),
    createdBy: text('createdBy'),
    createdAt: text('createdAt').notNull(),
  },
  (table) => [
    uniqueIndex('entry_versions_entry_version_unique').on(table.entryId, table.version),
  ]
)
