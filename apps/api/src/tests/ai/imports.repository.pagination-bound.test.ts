import { describe, expect, it } from 'bun:test'
import { createDb } from '@/database/db'
import { aiImportsRepository } from '@/ai/imports.repository'

type Emitted = { sql: string; params: unknown[] }

/**
 * Real Drizzle query builder over a recording D1 stand-in, so assertions are on
 * the SQL Drizzle actually emits. A negative or NaN `.limit()` argument makes
 * drizzle-orm 0.45.4 drop the LIMIT clause entirely (verified against this
 * schema) — which turns the paginated read into a full table scan.
 */
function createRecordingDb(rows: unknown[] = []) {
  const emitted: Emitted[] = []
  const statement = (entry: Emitted) => ({
    bind: (...params: unknown[]) => {
      entry.params = params
      return {
        all: async () => ({ results: rows }),
        raw: async () => rows,
        run: async () => ({}),
      }
    },
    all: async () => ({ results: rows }),
    raw: async () => rows,
    run: async () => ({}),
  })
  const fakeD1 = {
    prepare: (sql: string) => {
      const entry: Emitted = { sql, params: [] }
      emitted.push(entry)
      return statement(entry)
    },
  }
  return { emitted, db: createDb(fakeD1 as unknown as D1Database) }
}

/** Last emitted statement is the page query (the first is the COUNT). */
function pageQuery(emitted: Emitted[]): Emitted {
  const page = emitted[emitted.length - 1]
  if (!page) throw new Error('expected the repository to emit SQL')
  return page
}

function boundValues(page: Emitted): { limit: number; offset: number } {
  const clauseIndex = (clause: 'limit' | 'offset') => page.sql.search(new RegExp(`(^|\\s)${clause}\\s+\\?`, 'i'))
  const paramAt = (index: number) => {
    let ordinal = 0
    for (let i = 0; i < index; i++) {
      if (page.sql[i] === '?') ordinal++
    }
    return Number(page.params[ordinal])
  }
  const limitIndex = clauseIndex('limit')
  const offsetIndex = clauseIndex('offset')
  return {
    limit: limitIndex >= 0 ? paramAt(limitIndex) : Number.NaN,
    offset: offsetIndex >= 0 ? paramAt(offsetIndex) : 0,
  }
}

const HOSTILE = [-1, 0, -100, Number.NaN, Number.POSITIVE_INFINITY, 1e9] as const

describe('aiImportsRepository.listSuggestions pagination bound (round-4 limits lane)', () => {
  it('always emits a LIMIT clause for hostile perPage values', async () => {
    for (const perPage of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await aiImportsRepository.listSuggestions(db, 'set-1', 'tenant-1', { perPage })
      expect(pageQuery(emitted).sql).toContain('limit ?')
    }
  })

  it('clamps every hostile perPage into [1, 100]', async () => {
    for (const perPage of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await aiImportsRepository.listSuggestions(db, 'set-1', 'tenant-1', { perPage })
      const { limit } = boundValues(pageQuery(emitted))
      expect(Number.isFinite(limit)).toBe(true)
      expect(limit).toBeGreaterThanOrEqual(1)
      expect(limit).toBeLessThanOrEqual(100)
    }
  })

  it('emits no OFFSET clause that could go negative for hostile page values', async () => {
    for (const page of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await aiImportsRepository.listSuggestions(db, 'set-1', 'tenant-1', { page, perPage: 20 })
      const { limit, offset } = boundValues(pageQuery(emitted))
      expect(pageQuery(emitted).sql).toContain('limit ?')
      expect(limit).toBeLessThanOrEqual(100)
      expect(Number.isFinite(offset)).toBe(true)
      expect(offset).toBeGreaterThanOrEqual(0)
    }
  })

  it('bounds the page window so a large page cannot scan past 10000 rows', async () => {
    const { emitted, db } = createRecordingDb()
    await aiImportsRepository.listSuggestions(db, 'set-1', 'tenant-1', { page: 1e9, perPage: 100 })
    const { limit, offset } = boundValues(pageQuery(emitted))
    expect(limit).toBeGreaterThanOrEqual(1)
    expect(limit).toBeLessThanOrEqual(100)
    expect(offset + limit).toBeLessThanOrEqual(10000)
  })

  it('keeps a well-formed request unchanged (page 2, perPage 10)', async () => {
    const { emitted, db } = createRecordingDb()
    await aiImportsRepository.listSuggestions(db, 'set-1', 'tenant-1', { page: 2, perPage: 10 })
    const { limit, offset } = boundValues(pageQuery(emitted))
    expect(limit).toBe(10)
    expect(offset).toBe(10)
  })
})
