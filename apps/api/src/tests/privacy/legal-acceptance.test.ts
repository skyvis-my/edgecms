import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import type { Database as AppDatabase } from '@/database/db'
import {
  LEGAL_DOCUMENT_VERSION,
  legalAcceptanceService,
} from '@/privacy/legal-acceptance.service'

const MIGRATIONS_DIR = join(import.meta.dir, '../../../drizzle/migrations')

function createMigratedDb(): AppDatabase {
  const sqlite = new Database(':memory:')
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
  for (const f of files) {
    sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'))
  }
  return drizzle(sqlite) as unknown as AppDatabase
}

describe('legalAcceptanceService', () => {
  it('records an acceptance idempotently per user+document+version', async () => {
    const db = createMigratedDb()
    const first = await legalAcceptanceService.record(db, {
      userId: 'alice',
      document: 'privacy_policy',
      version: '2026-10-28',
      ipAddress: '203.0.113.7',
    })
    expect(first.success).toBe(true)
    if (!first.success) return

    const second = await legalAcceptanceService.record(db, {
      userId: 'alice',
      document: 'privacy_policy',
      version: '2026-10-28',
    })
    expect(second.success).toBe(true)
    if (!second.success) return
    expect(second.data.id).toBe(first.data.id)

    const listed = await legalAcceptanceService.listForUser(db, 'alice')
    expect(listed).toEqual([
      {
        id: first.data.id,
        document: 'privacy_policy',
        version: '2026-10-28',
        acceptedAt: first.data.acceptedAt,
      },
    ])
  })

  it('rejects unknown documents', async () => {
    const db = createMigratedDb()
    const result = await legalAcceptanceService.record(db, {
      userId: 'alice',
      document: 'house_rules',
      version: '2026-10-28',
    })
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.code).toBe('VALIDATION')
  })

  it('records the initial sign-up acceptances', async () => {
    const db = createMigratedDb()
    await legalAcceptanceService.recordInitialAcceptances(db, { userId: 'bob' })

    const listed = await legalAcceptanceService.listForUser(db, 'bob')
    expect(listed.map((row) => row.document).sort()).toEqual([
      'privacy_policy',
      'terms_of_service',
    ])
    expect(listed.every((row) => row.version === LEGAL_DOCUMENT_VERSION)).toBe(true)
  })
})
