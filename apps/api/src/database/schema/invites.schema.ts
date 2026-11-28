import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { user } from './auth.schema'
import { tenants } from './tenants.schema'

export const signupInvites = sqliteTable(
  'signup_invites',
  {
    id: text('id').primaryKey(),
    tokenHash: text('tokenHash').notNull(),
    email: text('email').notNull(),
    tenantId: text('tenantId').references(() => tenants.id, { onDelete: 'cascade' }),
    tenantRole: text('tenantRole'),
    createdBy: text('createdBy').references(() => user.id, { onDelete: 'set null' }),
    expiresAt: integer('expiresAt').notNull(),
    usedAt: integer('usedAt'),
    usedBy: text('usedBy').references(() => user.id, { onDelete: 'set null' }),
    revoked: integer('revoked', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('createdAt').notNull(),
  },
  (table) => [
    uniqueIndex('signup_invites_token_hash_unique').on(table.tokenHash),
    index('signup_invites_email_idx').on(table.email),
  ]
)
