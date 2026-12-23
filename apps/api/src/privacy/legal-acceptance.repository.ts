import { and, asc, eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import {
  LEGAL_DOCUMENT_IDS,
  legalAcceptances,
  type LegalDocumentId,
} from '@/database/schema'

export { LEGAL_DOCUMENT_IDS, type LegalDocumentId }

export const legalAcceptanceRepository = {
  documentIds(): readonly LegalDocumentId[] {
    return LEGAL_DOCUMENT_IDS
  },

  findByUserDocumentVersion(
    db: Database,
    input: { userId: string; document: LegalDocumentId; version: string }
  ) {
    return db
      .select({
        id: legalAcceptances.id,
        document: legalAcceptances.document,
        version: legalAcceptances.version,
        acceptedAt: legalAcceptances.acceptedAt,
      })
      .from(legalAcceptances)
      .where(
        and(
          eq(legalAcceptances.userId, input.userId),
          eq(legalAcceptances.document, input.document),
          eq(legalAcceptances.version, input.version)
        )
      )
      .limit(1)
  },

  async insert(
    db: Database,
    row: {
      id: string
      userId: string
      document: LegalDocumentId
      version: string
      acceptedAt: string
      ipAddress: string | null
      userAgent: string | null
    }
  ) {
    await db.insert(legalAcceptances).values(row)
  },

  listForUser(db: Database, userId: string) {
    return db
      .select({
        id: legalAcceptances.id,
        document: legalAcceptances.document,
        version: legalAcceptances.version,
        acceptedAt: legalAcceptances.acceptedAt,
      })
      .from(legalAcceptances)
      .where(eq(legalAcceptances.userId, userId))
      .orderBy(asc(legalAcceptances.acceptedAt))
  },
}
