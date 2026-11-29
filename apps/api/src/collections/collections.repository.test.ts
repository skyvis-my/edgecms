import { describe, expect, it } from 'bun:test'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import type { Database } from '@/database/db'
const { collectionsRepository } = await import(`./collections.repository?bypass=${Date.now()}`)

function makeCaptureDb() {
  const captured: Array<{ sql: string; params: unknown[] }> = []
  const db = drizzle(async (sql, params) => {
    captured.push({ sql, params })
    return { rows: [] }
  })
  return { db: db as unknown as Database, captured }
}

describe('collectionsRepository fail-closed tenant scope', () => {
  const emptyDb = {} as Database

  it('findAll throws when tenantId is omitted', async () => {
    expect(collectionsRepository.findAll(emptyDb)).rejects.toThrow(/Tenant scope is required/)
  })

  it('findById throws when tenantId is omitted', async () => {
    expect(collectionsRepository.findById(emptyDb, 'c1')).rejects.toThrow(/Tenant scope is required/)
  })

  it('findBySlug throws when tenantId is omitted', async () => {
    expect(collectionsRepository.findBySlug(emptyDb, 'slug')).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('findByIds throws when tenantId is omitted', async () => {
    expect(collectionsRepository.findByIds(emptyDb, ['c1'])).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('update/deleteById throw when tenantId is omitted', async () => {
    expect(collectionsRepository.update(emptyDb, 'c1', { name: 'x' })).rejects.toThrow(
      /Tenant scope is required/
    )
    expect(collectionsRepository.deleteById(emptyDb, 'c1')).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('explicit "global" scope is allowed and scoped in SQL', async () => {
    const { db, captured } = makeCaptureDb()
    await collectionsRepository.findById(db, 'c1', 'global')
    expect(captured[0]!.sql).toMatch(/tenant_?id/i)
    expect(captured[0]!.params).toContain('global')
  })
})

describe('collectionsRepository findSlugsByPrefix LIKE escaping', () => {
  it('declares ESCAPE so backslash-escaped % and _ match literally', async () => {
    const { db, captured } = makeCaptureDb()
    await collectionsRepository.findSlugsByPrefix(db, 'a%b_c', 't1')
    const query = captured[0]!
    expect(query.sql).toMatch(/like/i)
    expect(query.sql).toMatch(/escape/i)
    expect(query.params).toContain('a\\%b\\_c%')
  })
})