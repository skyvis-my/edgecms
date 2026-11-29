import { describe, expect, it } from 'bun:test'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import type { Database } from '@/database/db'
const { entriesRepository } = await import(`./entries.repository?bypass=${Date.now()}`)

/** Captures compiled SQL + bind params; returns no rows. */
function makeCaptureDb() {
  const captured: Array<{ sql: string; params: unknown[] }> = []
  const db = drizzle(async (sql, params) => {
    captured.push({ sql, params })
    return { rows: [] }
  })
  return { db: db as unknown as Database, captured }
}

describe('entriesRepository fail-closed tenant scope', () => {
  const emptyDb = {} as Database

  it('findById throws when tenantId is omitted', async () => {
    expect(entriesRepository.findById(emptyDb, 'e1')).rejects.toThrow(/Tenant scope is required/)
  })

  it('findAll throws when tenantId is omitted', async () => {
    expect(entriesRepository.findAll(emptyDb, {})).rejects.toThrow(/Tenant scope is required/)
  })

  it('findByIds throws when tenantId is omitted', async () => {
    expect(entriesRepository.findByIds(emptyDb, ['e1'])).rejects.toThrow(/Tenant scope is required/)
  })

  it('findByCollectionAndSlug throws when tenantId is omitted', async () => {
    expect(entriesRepository.findByCollectionAndSlug(emptyDb, 'c1', 'slug')).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('update throws when tenantId is omitted (no unscoped write)', async () => {
    expect(entriesRepository.update(emptyDb, 'e1', { slug: 'x' })).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('updateWithVersion throws when tenantId is omitted', async () => {
    expect(entriesRepository.updateWithVersion(emptyDb, 'e1', 1, { slug: 'x' })).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('deleteById throws when tenantId is omitted', async () => {
    expect(entriesRepository.deleteById(emptyDb, 'e1')).rejects.toThrow(/Tenant scope is required/)
  })

  it('findSlugsByPrefix throws when tenantId is omitted', async () => {
    expect(entriesRepository.findSlugsByPrefix(emptyDb, 'c1', 'slug')).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('explicit "global" scope is allowed and appears in the tenant predicate', async () => {
    const { db, captured } = makeCaptureDb()
    await entriesRepository.findById(db, 'e1', 'global')
    expect(captured.length).toBeGreaterThan(0)
    expect(captured[0]!.sql).toMatch(/tenant_?id/i)
    expect(captured[0]!.params).toContain('global')
  })

  it('tenant-scoped update/delete always include the tenant predicate', async () => {
    const { db, captured } = makeCaptureDb()
    await entriesRepository.update(db, 'e1', { slug: 'x' }, 't1')
    await entriesRepository.deleteById(db, 'e1', 't1')
    for (const { sql, params } of captured) {
      expect(sql).toMatch(/tenant_?id/i)
      expect(params).toContain('t1')
    }
  })
})

describe('entriesRepository findSlugsByPrefix LIKE escaping', () => {
  it('declares ESCAPE so backslash-escaped % and _ match literally', async () => {
    const { db, captured } = makeCaptureDb()
    await entriesRepository.findSlugsByPrefix(db, 'c1', 'a%b_c', 't1')
    const query = captured[0]!
    expect(query.sql).toMatch(/like/i)
    expect(query.sql).toMatch(/escape/i)
    // The bound pattern keeps the backslash escapes for % and _.
    expect(query.params).toContain('a\\%b\\_c%')
  })
})

describe('entriesRepository page upper bound', () => {
  it('findAll clamps page so page*perPage <= 10000', async () => {
    const { db, captured } = makeCaptureDb()
    await entriesRepository.findAll(db, { tenantId: 't1', page: 1_000_000, perPage: 100 })
    const rowQuery = captured.find((c) => c.sql.includes('offset'))
    expect(rowQuery).toBeDefined()
    // offset = (100 - 1) * 100 = 9900, never (1000000 - 1) * 100
    expect(rowQuery!.params).toContain(9900)
    expect(rowQuery!.params).not.toContain(99_999_900)
  })

  it('findVisibleByCollection clamps page so page*perPage <= 10000', async () => {
    const { db, captured } = makeCaptureDb()
    await entriesRepository.findVisibleByCollection(db, {
      collectionId: 'c1',
      page: 1_000_000,
      perPage: 100,
    })
    const rowQuery = captured.find((c) => c.sql.includes('offset'))
    expect(rowQuery).toBeDefined()
    expect(rowQuery!.params).toContain(9900)
  })
})