import { index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { user } from './auth.schema'

export const LEGAL_DOCUMENT_IDS = ['terms_of_service', 'privacy_policy', 'dpa'] as const
export type LegalDocumentId = (typeof LEGAL_DOCUMENT_IDS)[number]

export const legalAcceptances = sqliteTable(
  'legal_acceptances',
  {
    id: text('id').primaryKey(),
    userId: text('userId')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    document: text('document').notNull().$type<LegalDocumentId>(),
    version: text('version').notNull(),
    acceptedAt: text('acceptedAt').notNull(),
    ipAddress: text('ipAddress'),
    userAgent: text('userAgent'),
  },
  (table) => [
    uniqueIndex('legal_acceptances_user_document_version_unique').on(
      table.userId,
      table.document,
      table.version
    ),
    index('legal_acceptances_user_id_idx').on(table.userId),
  ]
)
