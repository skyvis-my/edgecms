import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

// Prefer REAL drizzle/schema when deps are installed (avoids leaking fake SQL
// builders into sibling suites); fall back to inspectable fakes when absent.
vi.mock('drizzle-orm', async () => {
  try {
    const realPath = Bun.resolveSync('drizzle-orm', import.meta.dir)
    return await import(`${realPath}?real`)
  } catch {
    return {
      eq: vi.fn((column: unknown, value: unknown) => ({ op: 'eq', column, value })),
      and: vi.fn((...conditions: unknown[]) => ({ op: 'and', conditions })),
      or: vi.fn((...conditions: unknown[]) => ({ op: 'or', conditions })),
      isNull: vi.fn((column: unknown) => ({ op: 'isNull', column })),
      lte: vi.fn((column: unknown, value: unknown) => ({ op: 'lte', column, value })),
      asc: vi.fn((column: unknown) => ({ op: 'asc', column })),
      sql: vi.fn((...args: unknown[]) => ({ op: 'sql', args })),
    }
  }
})
vi.mock('@/database/schema/assets.schema', async () => {
  try {
    // Non-literal specifier: tsc cannot resolve query-suffixed modules.
    const realModule = '../database/schema/assets.schema.ts?real'
    return await import(realModule)
  } catch {
    return {
      r2GcOutbox: {
        status: 'col:status',
        tenantId: 'col:tenant_id',
        nextAttemptAt: 'col:next_attempt_at',
        createdAt: 'col:created_at',
        objectKey: 'col:object_key',
        attempts: 'col:attempts',
      },
    }
  }
})
vi.mock('@/observability/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

// Cache-busting import: sibling suites may have loaded this module already.
const { r2GcRepository, sweepR2GcOutbox } = await import(
  `./r2-gc.repository?bypass=${Date.now()}`
)
type R2GcRow = {
  id: string
  tenantId: string
  objectKey: string
  status: string
  attempts: number
  nextAttemptAt: string | null
  createdAt: string
}

type WhereCondition = Record<string, unknown>

function chainableSelect(rows: R2GcRow[]) {
  const captured: { where?: WhereCondition } = {}
  const all = vi.fn(async () => rows)
  const limit = vi.fn(() => ({ all }))
  const orderBy = vi.fn(() => ({ limit, all }))
  const where = vi.fn((condition: WhereCondition) => {
    captured.where = condition
    return { orderBy, limit, all }
  })
  const from = vi.fn(() => ({ where }))
  return { db: { select: vi.fn(() => ({ from })), update: vi.fn() }, captured, where }
}

/**
 * True when the WHERE tree references the tenant_id column. Works with both
 * real drizzle SQL trees (queryChunks + Column.name) and the fallback fakes
 * ({op:'eq', column:'col:tenant_id'}).
 */
function mentionsTenantColumn(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const n = node as Record<string, unknown>
  if (typeof n.column === 'string' && n.column.includes('tenant_id')) return true
  if (n.name === 'tenant_id') return true
  if (Array.isArray(n.queryChunks) && n.queryChunks.some(mentionsTenantColumn)) return true
  if (Array.isArray(n.conditions) && n.conditions.some(mentionsTenantColumn)) return true
  return false
}

const T1_ROW: R2GcRow = {
  id: 'a',
  tenantId: 't1',
  objectKey: 'tenants/t1/assets/a1/original/photo.jpg',
  status: 'pending',
  attempts: 0,
  nextAttemptAt: null,
  createdAt: '2024-01-01',
}

describe('r2GcRepository tenant-scoped claims', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('claimPending filters by tenantId when provided', async () => {
    const { db, captured } = chainableSelect([T1_ROW])
    const claimed = await r2GcRepository.claimPending(db as unknown as Database, 10, 't1')
    expect(claimed).toEqual([T1_ROW])
    expect(mentionsTenantColumn(captured.where)).toBe(true)
  })

  it('claimPending stays unscoped for the global cron sweep (no tenantId)', async () => {
    const { db, captured } = chainableSelect([T1_ROW])
    await r2GcRepository.claimPending(db as unknown as Database, 10)
    expect(mentionsTenantColumn(captured.where)).toBe(false)
  })

  it('sweepR2GcOutbox passes tenantId through to claims', async () => {
    const { db, captured } = chainableSelect([T1_ROW])
    const r2 = { delete: vi.fn(async () => undefined) }
    const result = await sweepR2GcOutbox(db as unknown as Database, r2, { tenantId: 't1' })
    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(mentionsTenantColumn(captured.where)).toBe(true)
    expect(r2.delete).toHaveBeenCalledWith(T1_ROW.objectKey)
  })

  it('sweepR2GcOutbox without tenantId claims globally', async () => {
    const { db, captured } = chainableSelect([T1_ROW])
    const r2 = { delete: vi.fn(async () => undefined) }
    await sweepR2GcOutbox(db as unknown as Database, r2)
    expect(mentionsTenantColumn(captured.where)).toBe(false)
  })
})