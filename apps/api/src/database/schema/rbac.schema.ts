import { index, sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { tenants } from './tenants.schema'

/**
 * Roles table — stores custom roles for RBAC.
 *
 * Each role belongs to a tenant and can be assigned to users.
 * Built-in roles (viewer, editor, admin, owner) are seeded on tenant creation.
 */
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

/**
 * Permissions table — stores granular permissions for each role.
 *
 * Each permission grants a specific action on a subject.
 * The vocabulary is defined by auth/authorization.ts `DB_SUBJECT_KINDS`
 * (`*:*`, `collection:*|<slug>`, `entry:*|<slug>`, `asset:`, `user:`, `settings:`,
 * `webhooks:`); the gate ignores anything else and the write path refuses it.
 * Actions: 'create', 'read', 'update', 'delete', 'publish', 'mutate', 'manage', '*'
 */
export const permissions = sqliteTable('permissions', {
  id: text('id').primaryKey(),
  roleId: text('role_id')
    .notNull()
    .references(() => roles.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull(),
  action: text('action').notNull(),
  /**
   * RESERVED — the runtime does not evaluate this.
   *
   * A row with a non-NULL condition here grants NOTHING: the CASL gate refuses
   * rows it cannot honour (auth/authorization.ts `hasUnenforceableConditions`),
   * and the write path refuses to store conditions at all
   * (auth/rbac.service.ts `validatePermissionTuple`). Column kept so a future
   * evaluator has somewhere to live and existing rows survive; implementing the
   * evaluator means deleting those two guards in the same change.
   */
  conditions: text('conditions'),

  createdAt: text('created_at').notNull(),
}, (table) => [
  index('permissions_role_id_idx').on(table.roleId),
])
