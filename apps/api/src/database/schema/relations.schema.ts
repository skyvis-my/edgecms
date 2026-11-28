import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { sql } from 'drizzle-orm'
import { collections } from '@/database/schema/collections.schema'
import { entries } from '@/database/schema/entries.schema'

export const relations = sqliteTable(
  'relations',
  {
    id: text('id').primaryKey(),
    sourceEntryId: text('sourceEntryId')
      .notNull()
      .references(() => entries.id, { onDelete: 'cascade' }),
    targetEntryId: text('targetEntryId')
      .notNull()
      .references(() => entries.id, { onDelete: 'cascade' }),
    sourceCollectionId: text('sourceCollectionId')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    targetCollectionId: text('targetCollectionId')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    relationType: text('relationType').notNull(),
    fieldName: text('fieldName').notNull(),
    sortOrder: integer('sortOrder').notNull().default(0),
    tenantId: text('tenantId').notNull().default('global'),
    createdAt: text('createdAt').notNull(),
    updatedAt: text('updatedAt').notNull(),
  },
  (table) => [
    index('relations_source_field_idx').on(table.sourceEntryId, table.fieldName, table.sortOrder),
    index('relations_target_idx').on(table.targetEntryId),
    index('relations_source_collection_idx').on(table.sourceCollectionId),
    index('relations_target_collection_idx').on(table.targetCollectionId),
    uniqueIndex('relations_source_target_field_unique').on(
      table.sourceEntryId,
      table.targetEntryId,
      table.fieldName
    ),
    uniqueIndex('relations_one_to_one_unique')
      .on(table.sourceEntryId, table.fieldName)
      .where(sql`${table.relationType} = 'one-to-one'`),
    index('relations_tenant_source_idx').on(table.tenantId, table.sourceEntryId),
  ]
)
