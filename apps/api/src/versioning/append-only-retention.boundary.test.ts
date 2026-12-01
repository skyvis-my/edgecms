/**
 * Lane μ2, Defect 1 item 4: `readBoundary` in append-only-retention.service.ts returned
 * `null` for BOTH "the tenant holds fewer rows than keepLatest" and "the boundary read
 * threw". The collapse was honest in prose (the reason text named both) but not separable in
 * the returned value, so a caller could not tell an outage from an empty tenant — the same
 * asymmetry defect as enforceRetention's 'Entry not found'.
 *
 * Real-SQL harness, with the boundary read forced to fail by dropping the table after the
 * policy resolves: the failure is genuine SQL, not a mocked chain.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { pruneAppendOnlyTables } from './append-only-retention.service'

const TENANT = 'tenant-mu2-boundary'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  // bun:sqlite with `file::memory:` is a genuinely private in-memory DB; the default libsql
  // URL resolves to a process-wide SHARED one and would let other suites shift this boundary.
  harness = await createRealD1({ backend: 'bun:sqlite', url: 'file::memory:' })
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

describe('append-only boundary read failure is separable', () => {
  it('marks boundaryUnresolved when the boundary read throws', async () => {
    // change_log exists but is EMPTY for this tenant -> legitimate "fewer rows than
    // keepLatest": prunes nothing, and must NOT be flagged as an outage.
    const empty = await pruneAppendOnlyTables(db, {
      tenantId: TENANT,
      tables: ['change_log'],
      config: { change_log: { enabled: true, maxAgeDays: 30, keepLatest: 5 } },
    })
    const emptyResult = empty[0]
    expect(emptyResult).toBeDefined()
    expect(emptyResult?.deleted).toBe(0)
    expect(emptyResult?.boundaryUnresolved).toBeUndefined()

    // Now make the read itself fail by removing the table out from under the pruner.
    await harness.execute('DROP TABLE change_log', [])
    const broken = await pruneAppendOnlyTables(db, {
      tenantId: TENANT,
      tables: ['change_log'],
      config: { change_log: { enabled: true, maxAgeDays: 30, keepLatest: 5 } },
    })
    const brokenResult = broken[0]
    expect(brokenResult).toBeDefined()
    // Still fails closed: no deletion is attempted on an unidentifiable boundary.
    expect(brokenResult?.deleted).toBe(0)
    // RED against the pre-fix service: the field did not exist, so an outage looked exactly
    // like the empty-tenant case above.
    expect(brokenResult?.boundaryUnresolved).toBe(true)
    // The outage reason must not be the empty-tenant reason, and vice versa: two runs that
    // both delete 0 rows have to say different things about why.
    expect(brokenResult?.reason).toContain('Boundary read FAILED')
    expect(brokenResult?.reason).not.toBe(emptyResult?.reason)
    expect(emptyResult?.reason).not.toContain('Boundary read FAILED')
  })
})
