import { describe, expect, it, vi, beforeEach } from 'bun:test'
import type { Database } from '@/database/db'
import { r2GcRepository, sweepR2GcOutbox, type R2GcRow } from '../../assets/r2-gc.repository'

function chainableSelect(rows: unknown[]) {
  const all = vi.fn(async () => rows)
  const limit = vi.fn(() => ({ all }))
  const orderBy = vi.fn(() => ({ limit, all }))
  const where = vi.fn(() => ({ orderBy, limit, all }))
  const from = vi.fn(() => ({ where }))
  return { select: vi.fn(() => ({ from })), all, limit, orderBy, where }
}

function chainableUpdate() {
  // where() is declared with its real (condition) parameter so tests can
  // assert on the recorded WHERE tree (calls[n][0]) with a typed tuple.
  const where = vi.fn(async (_cond: unknown) => undefined)
  const set = vi.fn(() => ({ where }))
  return { update: vi.fn(() => ({ set })), set, where }
}

/**
 * True when the WHERE tree references the tenant_id column (real drizzle
 * SQL trees expose queryChunks; column nodes carry name 'tenant_id').
 */
function mentionsTenantColumn(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const n = node as Record<string, unknown>
  if (n.name === 'tenant_id') return true
  if (Array.isArray(n.queryChunks) && n.queryChunks.some(mentionsTenantColumn)) return true
  if (Array.isArray(n.conditions) && n.conditions.some(mentionsTenantColumn)) return true
  return false
}

describe('r2GcRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('enqueueKeys inserts one row per unique key', async () => {
    const onConflictDoNothing = vi.fn(async () => undefined)
    const values: ReturnType<typeof vi.fn> = vi.fn(() => ({ onConflictDoNothing }))
    const db = { insert: vi.fn(() => ({ values })) }

    const ok = await r2GcRepository.enqueueKeys(db as unknown as Database, 't1', [
      'k1',
      'k2',
      'k1',
      '',
    ])

    expect(ok).toBe(true)
    expect(db.insert).toHaveBeenCalledTimes(1)
    expect(values).toHaveBeenCalledTimes(1)
    const rows = (values.mock.calls[0] as unknown as [{ objectKey: string; tenantId: string }[]])[0]
    expect(rows.map((r) => r.objectKey).sort()).toEqual(['k1', 'k2'])
    expect(rows[0]?.tenantId).toBe('t1')
    expect(onConflictDoNothing).toHaveBeenCalledTimes(1)
  })

  it('enqueueKeys returns true without touching the DB when empty', async () => {
    const db = { insert: vi.fn() }
    const ok = await r2GcRepository.enqueueKeys(db as unknown as Database, 't1', [])
    expect(ok).toBe(true)
    expect(db.insert).not.toHaveBeenCalled()
  })

  it('enqueueKeys returns false on drivers without insert', async () => {
    const ok = await r2GcRepository.enqueueKeys({} as Database, 't1', ['k1'])
    expect(ok).toBe(false)
  })

  it('claimPending returns due rows oldest-first with limit', async () => {
    const rows: R2GcRow[] = [
      { id: 'a', tenantId: 't1', objectKey: 'k1', status: 'pending', attempts: 0, nextAttemptAt: null, createdAt: '2024-01-01' },
      { id: 'b', tenantId: 't1', objectKey: 'k2', status: 'pending', attempts: 0, nextAttemptAt: null, createdAt: '2024-01-02' },
    ]
    const { select, orderBy, limit } = chainableSelect(rows)
    const db = { select }

    const claimed = await r2GcRepository.claimPending(db as unknown as Database, 10)

    expect(claimed).toEqual(rows)
    expect(orderBy).toHaveBeenCalledTimes(1)
    expect(limit).toHaveBeenCalledWith(10)
  })

  it('claimPending returns empty on drivers without select', async () => {
    const claimed = await r2GcRepository.claimPending({} as Database, 10)
    expect(claimed).toEqual([])
  })

  it('markSentByKey/markFailedByKey update by object key, scoped when tenantId is passed', async () => {
    const { update, set, where } = chainableUpdate()
    const db = { update }

    await r2GcRepository.markSentByKey(db as unknown as Database, 'k1')
    expect(update).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'sent', nextAttemptAt: null })
    )
    expect(where).toHaveBeenCalledTimes(1)
    // Legacy 2-arg call: key-only predicate (documented fallback).
    expect(mentionsTenantColumn(where.mock.calls[0]?.[0])).toBe(false)

    await r2GcRepository.markFailedByKey(db as unknown as Database, 'k2')
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending', nextAttemptAt: expect.any(String) })
    )
    expect(mentionsTenantColumn(where.mock.calls[1]?.[0])).toBe(false)

    // Scoped call: the WHERE tree must carry the tenant_id predicate.
    await r2GcRepository.markSentByKey(db as unknown as Database, 'k1', 't1')
    expect(mentionsTenantColumn(where.mock.calls[2]?.[0])).toBe(true)
  })
})

describe('sweepR2GcOutbox', () => {
  it('deletes claimed keys and marks them sent, passing each row tenantId to the UPDATE', async () => {
    const rows = [
      { id: 'a', tenantId: 't1', objectKey: 'k1', status: 'pending' },
      { id: 'b', tenantId: 't2', objectKey: 'k1', status: 'pending' },
    ]
    const { select } = chainableSelect(rows)
    const { update, where } = chainableUpdate()
    const db = { select, update }
    const r2 = { delete: vi.fn(async () => undefined) }

    const result = await sweepR2GcOutbox(
      db as unknown as Database,
      r2 as unknown as Pick<R2Bucket, 'delete'>
    )

    expect(result).toEqual({ deleted: 2, failed: 0 })
    expect(r2.delete).toHaveBeenCalledTimes(2)
    // The sweep marks rows under their OWN tenant predicate — same key,
    // two tenants, two scoped UPDATEs (never one key-only blast).
    expect(where).toHaveBeenCalledTimes(2)
    expect(where.mock.calls.every((c) => mentionsTenantColumn(c[0]))).toBe(true)
  })

  it('marks failed keys for retry and reports counts', async () => {
    const rows = [
      { id: 'a', objectKey: 'k1', status: 'pending' },
      { id: 'b', objectKey: 'k2', status: 'pending' },
    ]
    const { select } = chainableSelect(rows)
    const { update, set } = chainableUpdate()
    const db = { select, update }
    const r2 = {
      delete: vi.fn(async (key: string) => {
        if (key === 'k1') throw new Error('R2 boom')
      }),
    }

    const result = await sweepR2GcOutbox(
      db as unknown as Database,
      r2 as unknown as Pick<R2Bucket, 'delete'>
    )

    expect(result).toEqual({ deleted: 1, failed: 1 })
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending', nextAttemptAt: expect.any(String) })
    )
  })

  it('returns zero counts when nothing is pending', async () => {
    const { select } = chainableSelect([])
    const db = { select }
    const r2 = { delete: vi.fn() }

    const result = await sweepR2GcOutbox(
      db as unknown as Database,
      r2 as unknown as Pick<R2Bucket, 'delete'>
    )

    expect(result).toEqual({ deleted: 0, failed: 0 })
    expect(r2.delete).not.toHaveBeenCalled()
  })
})
