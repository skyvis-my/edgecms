import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { user } from './auth.schema'


export const tenants = sqliteTable(
  'tenants',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'),
    localeCatalog: text('localeCatalog', { mode: 'json' }).notNull().$type<string[]>(),
    targetUrl: text('targetUrl'),
    corsOrigin: text('corsOrigin'),
    mediaUploadMaxBytes: integer('mediaUploadMaxBytes').notNull().default(5 * 1024 * 1024),
    mediaUploadMaxDimension: integer('mediaUploadMaxDimension').notNull().default(2048),
    mediaAllowedMimeTypes: text('mediaAllowedMimeTypes', { mode: 'json' })
      .notNull()
      .$type<string[]>(),
    aiEnabled: integer('aiEnabled', { mode: 'boolean' })
      .notNull()
      .$defaultFn(() => false),
    requireMfa: integer('requireMfa', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('createdAt').notNull(),
    updatedAt: text('updatedAt').notNull(),
  },
  (table) => [uniqueIndex('tenants_slug_unique').on(table.slug)]
)

export const tenantUsers = sqliteTable(
  'tenant_users',
  {
    tenantId: text('tenantId')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: text('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    createdAt: text('createdAt').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.userId] }),
    index('tenant_users_user_id_idx').on(table.userId),
  ]
)

export const tenantResources = sqliteTable('tenant_resources', {
  tenantId: text('tenantId')
    .primaryKey()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  d1DatabaseId: text('d1DatabaseId'),
  kvNamespaceId: text('kvNamespaceId'),
  r2BucketName: text('r2BucketName'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
})
