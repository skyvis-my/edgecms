import { index, sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { tenants } from './tenants.schema'

export const roles = sqliteTable('roles', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  uniqueIndex('roles_tenant_name_unique').on(table.tenantId, table.name),
])

export const permissions = sqliteTable('permissions', {
  id: text('id').primaryKey(),
  roleId: text('role_id')
    .notNull()
    .references(() => roles.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull(),
  action: text('action').notNull(),
  conditions: text('conditions'), // Optional JSON for field-level restrictions (future use)
  createdAt: text('created_at').notNull(),
}, (table) => [
  index('permissions_role_id_idx').on(table.roleId),
])
