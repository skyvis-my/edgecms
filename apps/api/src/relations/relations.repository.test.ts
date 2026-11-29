import { describe, expect, it } from 'bun:test'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import type { Database } from '@/database/db'
const { relationsRepository } = await import(`./relations.repository?bypass=${Date.now()}`)

function makeCaptureDb() {
  const captured: Array<{ sql: string; params: unknown[] }> = []
  const db = drizzle(async (sql, params) => {
    captured.push({ sql, params })
    return { rows: [] }
  })
  return { db: db as unknown as Database, captured }
}

describe('relationsRepository destructive ops are tenant-scoped', () => {
  const emptyDb = {} as Database

  it('unlink throws when tenantId is omitted', async () => {
    expect(relationsRepository.unlink(emptyDb, 'r1')).rejects.toThrow(/Tenant scope is required/)
  })

  it('unlinkByEntries throws when tenantId is omitted', async () => {
    expect(relationsRepository.unlinkByEntries(emptyDb, 'e1', 'e2', 'author')).rejects.toThrow(
      /Tenant scope is required/
    )
  })

  it('unlink always includes the tenant predicate', async () => {
    const { db, captured } = makeCaptureDb()
    await relationsRepository.unlink(db, 'r1', 't1')
    expect(captured[0]!.sql).toContain('delete')
    expect(captured[0]!.sql).toMatch(/tenant_?id/i)
    expect(captured[0]!.params).toContain('t1')
  })

  it('unlinkByEntries always includes the tenant predicate', async () => {
    const { db, captured } = makeCaptureDb()
    await relationsRepository.unlinkByEntries(db, 'e1', 'e2', 'author', 't1')
    expect(captured[0]!.sql).toMatch(/tenant_?id/i)
    expect(captured[0]!.params).toContain('t1')
  })
})