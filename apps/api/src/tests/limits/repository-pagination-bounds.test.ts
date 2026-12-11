/**
 * Round-4 limits lane (b1) — repository-level bounds for the audited dynamic
 * `.limit()` sites.
 *
 * drizzle-orm 0.45.4 drops the LIMIT clause entirely when the argument is
 * negative or NaN (verified in imports.repository.pagination-bound.test.ts), so
 * `Math.min(cap, Math.max(1, options.limit ?? N))` is NOT sufficient:
 * `Math.max(1, NaN)` is NaN and the cap disappears. Every repository bound must
 * reject non-finite input itself rather than trusting its caller.
 */
import { describe, expect, it } from 'bun:test'
import { createDb } from '@/database/db'
import { rbacRepository } from '@/auth/rbac.repository'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { assetsRepository } from '@/assets/assets.repository'
import { scheduleIntentsRepository } from '@/scheduling/schedule-intents.repository'

type Emitted = { sql: string; params: unknown[] }

function createRecordingDb() {
  const emitted: Emitted[] = []
  const forStatement = (entry: Emitted) => ({
    bind: (...params: unknown[]) => {
      entry.params = params
      return {
        all: async () => ({ results: [] }),
        raw: async () => [],
        run: async () => ({}),
        first: async () => undefined,
      }
    },
    all: async () => ({ results: [] }),
    raw: async () => [],
    run: async () => ({}),
    first: async () => undefined,
  })
  const fakeD1 = {
    prepare: (sql: string) => {
      const entry: Emitted = { sql, params: [] }
      emitted.push(entry)
      return forStatement(entry)
    },
    batch: async () => [],
  }
  return { emitted, db: createDb(fakeD1 as unknown as D1Database) }
}

const HOSTILE = [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, -Number.MAX_VALUE] as const

/** Binds of a clause are positional: count the `?` markers before it. */
function paramFor(statement: Emitted, clause: 'limit' | 'offset'): number {
  const index = statement.sql.search(new RegExp(`(^|\\s)${clause}\\s+\\?`, 'i'))
  if (index < 0) return Number.NaN
  let ordinal = 0
  for (let i = 0; i < index; i++) {
    if (statement.sql[i] === '?') ordinal++
  }
  return Number(statement.params[ordinal])
}

function firstStatement(emitted: Emitted[]): Emitted {
  const statement = emitted[0]
  if (!statement) throw new Error('expected the repository to emit SQL')
  return statement
}

function expectBounded(emitted: Emitted[], cap: number) {
  const statement = firstStatement(emitted)
  expect(statement.sql).toContain('limit ?')
  const limit = paramFor(statement, 'limit')
  expect(Number.isFinite(limit)).toBe(true)
  expect(limit).toBeGreaterThanOrEqual(1)
  expect(limit).toBeLessThanOrEqual(cap)
}

describe('repository limit bounds reject non-finite input', () => {
  it('rbacRepository.findRolesByTenant keeps its LIMIT for hostile limits', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await rbacRepository.findRolesByTenant(db, 't1', { limit })
      expectBounded(emitted, 100)
    }
  })

  it('rbacRepository.findPermissionsByRole keeps its LIMIT for hostile limits', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await rbacRepository.findPermissionsByRole(db, 'r1', { limit })
      expectBounded(emitted, 100)
    }
  })

  it('tenantsRepository.findAll keeps its LIMIT for hostile limits', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await tenantsRepository.findAll(db, { limit })
      expectBounded(emitted, 100)
    }
  })

  it('tenantsRepository.findAllWithUserCount keeps its LIMIT for hostile limits', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await tenantsRepository.findAllWithUserCount(db, { limit })
      expectBounded(emitted, 100)
    }
  })

  it('entriesRepository.findVersions keeps LIMIT and a non-negative OFFSET', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await entriesRepository.findVersions(db, 'e1', { limit, offset: limit })
      expectBounded(emitted, 100)
      // Drizzle emits no OFFSET clause at all for offset 0, so absence is the
      // safe outcome; a present clause must not be negative (pre-fix it was).
      const offset = paramFor(firstStatement(emitted), 'offset')
      if (Number.isFinite(offset)) expect(offset).toBeGreaterThanOrEqual(0)
    }
  })

  it('entriesRepository.findVersions bounds a hostile OFFSET at the page window (W4-03)', async () => {
    const { emitted, db } = createRecordingDb()
    await entriesRepository.findVersions(db, 'e1', { limit: 10, offset: 1_000_000_000 })
    const offset = paramFor(firstStatement(emitted), 'offset')
    // Literal mirrors MAX_PAGE_WINDOW in shared/utils/pagination.ts.
    expect(offset).toBeLessThanOrEqual(10000)
  })

  it('entriesRepository.findVersionMetadata keeps its LIMIT at its 500 cap', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await entriesRepository.findVersionMetadata(db, 'e1', { limit })
      expectBounded(emitted, 500)
    }
  })

  it('assetsRepository.findAll keeps its LIMIT for hostile limits', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await assetsRepository.findAll(db, 't1', { limit })
      expectBounded(emitted, 100)
    }
  })

  it('scheduleIntentsRepository.claimPending keeps its LIMIT for hostile limits', async () => {
    for (const limit of HOSTILE) {
      const { emitted, db } = createRecordingDb()
      await scheduleIntentsRepository.claimPending(db, limit, 't1')
      expectBounded(emitted, 100)
    }
  })
})
