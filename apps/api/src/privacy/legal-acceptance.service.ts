import type { D1Database } from '@cloudflare/workers-types'
import { createDb, type Database } from '@/database/db'
import type { ServiceResult } from '@/shared/utils/service-response'
import {
  LEGAL_DOCUMENT_IDS,
  legalAcceptanceRepository,
  type LegalDocumentId,
} from './legal-acceptance.repository'

type LegalError = { code: 'VALIDATION'; message: string }

export type RecordLegalAcceptanceInput = {
  userId: string
  document: string
  version: string
  ipAddress?: string | null
  userAgent?: string | null
  acceptedAt?: string
}

function fail(message: string): ServiceResult<never, LegalError> {
  return { success: false, error: { code: 'VALIDATION', message } }
}

/**
 * Version of the legal documents rendered on the sign-up page, recorded for
 * every newly created user. Kept in step with the SAAS fork's records.
 */
export const LEGAL_DOCUMENT_VERSION = '2026-10-21'

export const INITIAL_LEGAL_DOCUMENTS: readonly LegalDocumentId[] = [
  'terms_of_service',
  'privacy_policy',
]

function isLegalDocumentId(value: string): value is LegalDocumentId {
  return (legalAcceptanceRepository.documentIds() as readonly string[]).includes(value)
}

export const legalAcceptanceService = {
  async recordFromD1(d1: D1Database, input: RecordLegalAcceptanceInput) {
    return this.record(createDb(d1), input)
  },

  listForUserFromD1(d1: D1Database, userId: string) {
    return this.listForUser(createDb(d1), userId)
  },

  async record(
    db: Database,
    input: RecordLegalAcceptanceInput
  ): Promise<
    ServiceResult<
      { id: string; document: LegalDocumentId; version: string; acceptedAt: string },
      LegalError
    >
  > {
    if (!isLegalDocumentId(input.document)) {
      return fail(`document must be one of: ${LEGAL_DOCUMENT_IDS.join(', ')}`)
    }
    const version = input.version.trim()
    if (!version || version.length > 64) {
      return fail('version must be 1–64 characters')
    }

    const acceptedAt = input.acceptedAt ?? new Date().toISOString()
    const id = crypto.randomUUID()

    const existing = await legalAcceptanceRepository.findByUserDocumentVersion(db, {
      userId: input.userId,
      document: input.document,
      version,
    })

    if (existing[0]) {
      return { success: true, data: existing[0] }
    }

    await legalAcceptanceRepository.insert(db, {
      id,
      userId: input.userId,
      document: input.document,
      version,
      acceptedAt,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    })

    return {
      success: true,
      data: { id, document: input.document, version, acceptedAt },
    }
  },

  listForUser(db: Database, userId: string) {
    return legalAcceptanceRepository.listForUser(db, userId)
  },

  /**
   * Best-effort recording of the initial legal acceptances for a new user.
   * Never throws: a missing table (pre-migration) or a storage error must
   * not fail account creation.
   */
  async recordInitialAcceptances(
    db: Database,
    input: { userId: string; ipAddress?: string | null; userAgent?: string | null }
  ): Promise<void> {
    for (const document of INITIAL_LEGAL_DOCUMENTS) {
      try {
        await this.record(db, {
          userId: input.userId,
          document,
          version: LEGAL_DOCUMENT_VERSION,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        })
      } catch {
        // Best-effort by design; see doc comment above.
      }
    }
  },
}
