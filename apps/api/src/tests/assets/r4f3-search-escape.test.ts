/**
 * ROUND 4 / LANE r4f3-asset-lifecycle — DEFECT 3
 *
 * `assetsRepository.searchByTerm` escaped `%` and `_` into backslashes but
 * drizzle's `like()` emits no `ESCAPE` clause, and SQLite has no default escape
 * character. Consequences on a REAL SQLite engine:
 *   - a search for `my_photo` matches `myxphoto` (the `_` is a wildcard) and the
 *     escaping backslash itself makes a literal `_` search miss its own file;
 *   - `mimeTypePrefix` was passed through completely unescaped, so `%` widened
 *     the result set to every MIME type;
 *   - the ORDER BY expression built its LIKE pattern from the raw user term, so
 *     prefix-ranking used wildcards too.
 *
 * Every user-derived pattern must be escaped AND bound with `ESCAPE '\'`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { assetsRepository } from '../../assets/assets.repository'

const TENANT = 'tenant-acme'
const now = () => new Date().toISOString()

let harness: RealD1Harness
let db: Database

async function seedAsset(id: string, filename: string, mimeType: string): Promise<void> {
  const ts = now()
  await harness.execute(
    `INSERT INTO assets (id, tenant_id, filename, mime_type, size, original_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, TENANT, filename, mimeType, 1024, `tenants/acme/assets/${id}/original/${filename}`, ts, ts]
  )
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seedAsset('a-underscore', 'my_photo.png', 'image/png')
  await seedAsset('a-wildcard', 'myxphoto.png', 'image/png')
  await seedAsset('a-percent', '100%bonus.png', 'image/png')
  await seedAsset('a-plain', 'holiday-banner.jpg', 'image/jpeg')
  await seedAsset('a-backslash', 'snap\\shot.png', 'image/png')
})

afterEach(() => harness?.close())

async function search(term: string, extra: Record<string, unknown> = {}) {
  const rows = await assetsRepository.searchByTerm(db, {
    term,
    limit: 20,
    tenantId: TENANT,
    ...extra,
  })
  return rows.map((row) => row.id)
}

describe('searchByTerm treats user patterns literally', () => {
  it('finds a file named my_photo.png by the literal term my_photo', async () => {
    const ids = await search('my_photo')
    expect(ids).toContain('a-underscore')
  })

  it('does not let an underscore act as a single-character wildcard', async () => {
    const ids = await search('my_photo')
    expect(ids).not.toContain('a-wildcard')
  })

  it('matches a literal percent in a filename instead of a wildcard', async () => {
    expect(await search('100%bonus')).toEqual(['a-percent'])
  })

  it('searching for % matches only filenames containing a literal percent', async () => {
    // An unescaped pattern would make "%" match every row in the tenant.
    expect(await search('%')).toEqual(['a-percent'])
  })

  it('searching for _ matches only filenames containing a literal underscore', async () => {
    // An unescaped pattern would make "_" match every filename of length >= 2.
    expect(await search('_')).toEqual(['a-underscore'])
  })

  it('matches a literal backslash in a filename', async () => {
    expect(await search('snap\\shot')).toEqual(['a-backslash'])
  })

  it('still finds ordinary substring matches', async () => {
    expect(await search('banner')).toEqual(['a-plain'])
  })
})

describe('searchByTerm filter predicates', () => {
  it('mimeTypePrefix containing % cannot widen the result set', async () => {
    const ids = await search('photo', { mimeTypePrefix: '%' })
    expect(ids).toEqual([])
  })

  it('mimeTypePrefix filters on the literal prefix', async () => {
    expect((await search('photo', { mimeTypePrefix: 'image/png' })).sort()).toEqual([
      'a-underscore',
      'a-wildcard',
    ])
    expect(await search('photo', { mimeTypePrefix: 'image/jpeg' })).toEqual([])
  })

  it('folder predicate does not treat underscores as wildcards', async () => {
    await seedAsset('a-folder-hit', 'campaign_2026/hero.png', 'image/png')
    await seedAsset('a-folder-miss', 'campaign-2026/hero.png', 'image/png')

    const ids = await search('hero', { folder: 'campaign_2026' })
    expect(ids).toEqual(['a-folder-hit'])
  })

  it('tenant scoping still applies to the escaped query', async () => {
    const other = await assetsRepository.searchByTerm(db, {
      term: 'my_photo',
      limit: 20,
      tenantId: 'tenant-other',
    })
    expect(other).toEqual([])
  })
})
