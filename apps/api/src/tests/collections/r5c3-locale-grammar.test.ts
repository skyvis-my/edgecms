import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { count, eq } from 'drizzle-orm'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { collections } from '@/database/schema'
import { collectionsService } from '@/collections/collections.service'

const now = '2026-07-01T00:00:00.000Z'
const fields = [{ name: 'title', type: 'text', required: true, localizable: true }]

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

async function collectionRowCount(tenantId: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(collections)
    .where(eq(collections.tenantId, tenantId))
    .all()
  return rows[0]?.n ?? 0
}

/**
 * The public read path rejects any locale outside the BCP 47 grammar before it
 * touches KV (wave B), so a collection may only persist locales it can actually
 * deliver. Anything else is content the tenant was allowed to model and can then
 * never fetch.
 */
describe('collection locale grammar is validated on the write side', () => {
  it.each([
    ['en-us', 'lowercase region subtag'],
    ['en_US', 'underscore separator'],
    ['*', 'wildcard'],
    ['EN', 'uppercase language'],
    ['this-is-a-very-long-invalid-locale-token', 'over-long value'],
  ])('rejects create with supportedLocales [%s] (%s)', async (bad) => {
    const result = await collectionsService.create(
      db,
      { name: 'Articles', fields, defaultLocale: bad, supportedLocales: [bad] },
      'acme'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain(bad)
    }
    expect(await collectionRowCount('acme')).toBe(0)
  })

  it('rejects create when only one supportedLocales entry is malformed and names it', async () => {
    const result = await collectionsService.create(
      db,
      { name: 'Articles', fields, defaultLocale: 'en', supportedLocales: ['en', 'fr_FR', 'pt-BR'] },
      'acme'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('fr_FR')
      expect(result.error.message).not.toContain('pt-BR')
    }
    expect(await collectionRowCount('acme')).toBe(0)
  })

  it('rejects create when defaultLocale is malformed but supportedLocales is valid', async () => {
    const result = await collectionsService.create(
      db,
      { name: 'Articles', fields, defaultLocale: 'EN-us', supportedLocales: ['en'] },
      'acme'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('EN-us')
    }
    expect(await collectionRowCount('acme')).toBe(0)
  })

  it('accepts valid BCP 47 codes including script and region forms', async () => {
    const result = await collectionsService.create(
      db,
      {
        name: 'Articles',
        fields,
        defaultLocale: 'en',
        supportedLocales: ['en', 'zh-Hans-CN', 'pt-BR'],
      },
      'acme'
    )

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.supportedLocales).toEqual(['en', 'zh-Hans-CN', 'pt-BR'])
    }
    expect(await collectionRowCount('acme')).toBe(1)
  })

  it('rejects an update that introduces a malformed locale and leaves the row untouched', async () => {
    const created = await collectionsService.create(
      db,
      { name: 'Articles', fields, defaultLocale: 'en', supportedLocales: ['en', 'fr'] },
      'acme'
    )
    expect(created.success).toBe(true)
    if (!created.success) return

    const result = await collectionsService.update(
      db,
      created.data.id,
      { supportedLocales: ['en', 'fr', 'de-DE-de'] },
      'acme'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('de-DE-de')
    }

    const stored = await db
      .select()
      .from(collections)
      .where(eq(collections.id, created.data.id))
      .all()
    expect(stored[0]?.supportedLocales).toEqual(['en', 'fr'])
  })

  it('rejects an update whose defaultLocale is malformed', async () => {
    const created = await collectionsService.create(
      db,
      { name: 'Articles', fields, defaultLocale: 'en', supportedLocales: ['en'] },
      'acme'
    )
    expect(created.success).toBe(true)
    if (!created.success) return

    const result = await collectionsService.update(
      db,
      created.data.id,
      { defaultLocale: 'zh_Hans' },
      'acme'
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.code).toBe('VALIDATION_ERROR')
      expect(result.error.message).toContain('zh_Hans')
    }
  })

  it('accepts an update that adds a valid script+region locale', async () => {
    const created = await collectionsService.create(
      db,
      { name: 'Articles', fields, defaultLocale: 'en', supportedLocales: ['en'] },
      'acme'
    )
    expect(created.success).toBe(true)
    if (!created.success) return

    const result = await collectionsService.update(
      db,
      created.data.id,
      { supportedLocales: ['en', 'zh-Hans-CN'], defaultLocale: 'en' },
      'acme'
    )

    expect(result.success).toBe(true)
  })
})
