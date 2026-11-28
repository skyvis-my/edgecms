import { integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const collections = sqliteTable(
  'collections',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenantId').notNull().default('global'),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    singleton: integer('singleton', { mode: 'boolean' }).notNull().default(false),
    fields: text('fields', { mode: 'json' }).notNull().$type<
      Array<{
        name: string
        type: string
        required: boolean
        localizable: boolean
        options?: Record<string, unknown>
        renamedFrom?: string
        defaultValue?: unknown
      }>
    >(),
    defaultLocale: text('defaultLocale').notNull().default('en'),
    supportedLocales: text('supportedLocales', { mode: 'json' }).notNull().$type<string[]>(),
    createdAt: text('createdAt').notNull(),
    updatedAt: text('updatedAt').notNull(),
    displayName: text('displayName'),
    description: text('description'),
    icon: text('icon'),
    color: text('color'),
    listFields: text('listFields', { mode: 'json' }).$type<string[]>(),
    searchFields: text('searchFields', { mode: 'json' }).$type<string[]>(),
    defaultSort: text('defaultSort'),
    defaultSortOrder: text('defaultSortOrder'),
  },
  (table) => [
    uniqueIndex('collections_tenant_slug_unique').on(table.tenantId, table.slug),
  ]
)
