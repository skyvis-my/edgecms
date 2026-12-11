import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { drizzle } from 'drizzle-orm/d1'
import type { Database } from '@/database/db'

/**
 * Sync tenant isolation — the mechanism that actually exists.
 *
 * Tenants share the central D1: `tenant.middleware.ts` returns
 * `resources.mode: 'shared'` on all four return paths (`:141`, `:164`, `:214`,
 * `:254`), so `mode: 'isolated'` (tenant-context.ts:27) is never produced at
 * runtime and the isolated branch of `resolveTenantBindings`
 * (tenant-context.ts:96) is dead in production. Isolation therefore rests on
 * exactly two things, asserted below through the real code paths:
 *   1. the tenant-predicated `change_log` query built by sync.repository, and
 *   2. sync.controller's global-admin scope gate, which decides whether that
 *      predicate is applied at all.
 */

type CapturedQuery = { sql: string; params: unknown[] }

/**
 * A REAL Drizzle instance over a D1 double that records the compiled statement.
 * Nothing here reimplements the WHERE clause: whatever SQL the implementation
 * asks Drizzle to run is what the assertions read. If the implementation stops
 * binding a tenant, `sql`/`params` change on their own.
 */
function createRecordingDb(captured: CapturedQuery): Database {
  const d1 = {
    prepare(sql: string) {
      captured.sql = sql
      return {
        bind(...values: unknown[]) {
          captured.params = values
          return { raw: async () => [], all: async () => ({ results: [] }) }
        },
        raw: async () => [],
        all: async () => ({ results: [] }),
      }
    },
  } as unknown as D1Database
  return drizzle(d1) as unknown as Database
}

/** The WHERE clause alone: Drizzle always *selects* `tenantScope`, so scoping
 *  claims are about filtering, not about the projection list. */
function whereOf(sql: string): string {
  const index = sql.indexOf(' where ')
  return index === -1 ? '' : sql.slice(index)
}

// ---------------------------------------------------------------------------
// Part 1 — the data layer: does a resolved scope become a SQL predicate?
// ---------------------------------------------------------------------------
//
// `syncRepository` is imported UNMOCKED here, so these tests exercise the real
// `findChangesAfterCursor`. src/tests/sync/* replaces this module with a spy, so
// none of them can see the predicate disappear — dropping
// `eq(changeLog.tenantScope, tenantScope)` from sync.repository.ts:21 leaves all
// 68 of those tests green. This block is what pins it.

const { syncRepository } = await import(`../../sync/sync.repository?bypass=${Date.now()}`)

describe('Sync change_log query tenant predication (real sync.repository)', () => {
  let captured: CapturedQuery
  let db: Database

  beforeEach(() => {
    captured = { sql: '', params: [] }
    db = createRecordingDb(captured)
  })

  it('a resolved tenant scope compiles to a tenant equality predicate', async () => {
    await syncRepository.findChangesAfterCursor(db, {
      cursor: 0,
      limit: 10,
      tenantScope: 'tenant-acme',
    })

    // This predicate IS the isolation guarantee; without it the read spans tenants.
    expect(whereOf(captured.sql)).toContain('"change_log"."tenantScope" =')
    expect(captured.params).toContain('tenant-acme')
    expect(captured.params).not.toContain('tenant-globex')
  })

  it('two different scopes compile to two different bound predicates', async () => {
    await syncRepository.findChangesAfterCursor(db, {
      cursor: 0,
      limit: 10,
      tenantScope: 'tenant-acme',
    })
    const acmeParams = [...captured.params]

    const other: CapturedQuery = { sql: '', params: [] }
    await syncRepository.findChangesAfterCursor(createRecordingDb(other), {
      cursor: 0,
      limit: 10,
      tenantScope: 'tenant-globex',
    })

    expect(other.params).toContain('tenant-globex')
    expect(acmeParams).not.toEqual(other.params)
    expect(acmeParams).not.toContain('tenant-globex')
  })

  it('omitting the scope queries NULL-scoped rows only — not every tenant', async () => {
    await syncRepository.findChangesAfterCursor(db, { cursor: 0, limit: 10 })

    expect(whereOf(captured.sql)).toContain('"change_log"."tenantScope" is null')
    expect(whereOf(captured.sql)).not.toContain('"change_log"."tenantScope" =')
    // No tenant id is bound: an unscoped pull is bounded, not cross-tenant.
    expect(captured.params.filter((p) => typeof p === 'string')).toEqual([])
  })

  it('includeAllTenants is the ONLY shape that drops the tenant predicate', async () => {
    await syncRepository.findChangesAfterCursor(db, {
      cursor: 0,
      limit: 10,
      includeAllTenants: true,
    })

    expect(whereOf(captured.sql)).not.toContain('"tenantScope"')
    expect(whereOf(captured.sql)).toContain('"change_log"."sequence" >')
  })
})

// ---------------------------------------------------------------------------
// Part 2 — the scope gate: who may ask for a cross-tenant stream?
// ---------------------------------------------------------------------------
//
// `resolveGlobalSyncSelector` is module-private in sync.controller.ts and this
// lane may not edit implementations, so it is exercised through the real
// GET /pull route handler, as src/tests/sync/sync.controller.test.ts does. Here
// the repository IS replaced — with a recorder that forwards to the same
// three-branch WHERE the real module builds — so each request's actual scope
// arguments are observable while the controller stays under test.

const mockDb = {}
const mockKv = {} as KVNamespace
const pullQueries: CapturedQuery[] = []
const mockFindTenantBySlug = vi.fn()
const mockFindLatestSnapshot = vi.fn()
let mockAuthUser: { id: string; role?: string; email?: string; emailVerified?: boolean } = {
  id: 'u1',
  role: 'viewer',
  email: 'viewer@example.com',
}
let mockTenantContext:
  | { tenant: { id: string; slug: string; name: string; status: string } }
  | undefined

vi.mock('cloudflare:workers', () => ({ env: { DB: mockDb, CACHE: mockKv, MEDIA: {} as R2Bucket } }))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: mockAuthUser }
      },
    },
  }),
}))

vi.mock('@/tenants/tenants.repository', () => ({
  tenantsRepository: { findBySlug: mockFindTenantBySlug },
}))

vi.mock('@/collections/schema-snapshots.repository', () => ({
  schemaSnapshotsRepository: { findLatestSnapshot: mockFindLatestSnapshot },
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn() },
}))

vi.mock('@/commands/engine', () => ({ executeCommand: vi.fn() }))

vi.mock('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
  subscribeSyncEvents: () => () => {},
}))

vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: (ctx: unknown) => {
    if (!mockTenantContext || typeof ctx !== 'object' || ctx === null) return false
    Object.assign(ctx as Record<string, unknown>, { tenant: mockTenantContext })
    return true
  },
  getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
  resolveTenantBindings: () => ({ db: mockDb, kv: mockKv, r2: {} as R2Bucket }),
  verifyTenantMembership: vi.fn(async () => 'owner'),
}))

mock.module('../../sync/sync.repository', () => ({
  syncRepository: {
    findChangesAfterCursor: vi.fn(
      async (
        _db: Database,
        params: { cursor: number; limit: number; tenantScope?: string; includeAllTenants?: boolean }
      ) => {
        const { and, eq, gt, isNull } = await import('drizzle-orm')
        const { changeLog } = await import('@/database/schema')
        const captured: CapturedQuery = { sql: '', params: [] }
        const recording = createRecordingDb(captured)
        await recording
          .select()
          .from(changeLog)
          .where(
            params.includeAllTenants
              ? gt(changeLog.sequence, params.cursor)
              : params.tenantScope
                ? and(
                    gt(changeLog.sequence, params.cursor),
                    eq(changeLog.tenantScope, params.tenantScope)
                  )
                : and(gt(changeLog.sequence, params.cursor), isNull(changeLog.tenantScope))
          )
          .orderBy(changeLog.sequence)
          .limit(params.limit + 1)
        pullQueries.push(captured)
        return []
      }
    ),
    findExistingChangeLogEntry: vi.fn(async () => undefined),
    insertChangeLogEntry: vi.fn(async () => {}),
  },
}))

const { syncController } = await import(`../../sync/sync.controller?bypass=${Date.now()}`)

describe('Sync scope gate (GET /pull, real route handler)', () => {
  const app = new Elysia().use(syncController)

  beforeEach(() => {
    vi.clearAllMocks()
    pullQueries.length = 0
    mockTenantContext = undefined
    mockAuthUser = { id: 'u1', role: 'viewer', email: 'viewer@example.com' }
    mockFindTenantBySlug.mockResolvedValue({
      id: 'tenant-1',
      slug: 'tenant-a',
      name: 'Tenant A',
      status: 'active',
    })
    mockFindLatestSnapshot.mockResolvedValue(undefined)
  })

  it('non-admin cannot obtain a tenant scope: 403 before any change_log read', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=tenant-a')
    )

    expect(response.status).toBe(403)
    const body = (await response.json()) as { error?: { code?: string } }
    expect(body.error?.code).toBe('FORBIDDEN')
    // Denied means NO read happened at all — the gate precedes the query.
    expect(pullQueries).toHaveLength(0)
    expect(mockFindTenantBySlug).not.toHaveBeenCalled()
  })

  it('non-admin cannot obtain the wildcard all-tenant scope either', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=*')
    )

    expect(response.status).toBe(403)
    expect(pullQueries).toHaveLength(0)
  })

  it('an unverified super-admin allowlist email grants no cross-tenant scope', async () => {
    mockAuthUser = { id: 'u1', role: 'editor', email: 'root@example.com' }

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=tenant-a')
    )

    expect(response.status).toBe(403)
    expect(pullQueries).toHaveLength(0)
  })

  it('omitted slug lands on the GLOBAL channel, which is not "all tenants"', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10')
    )

    expect(response.status).toBe(200)
    expect(pullQueries).toHaveLength(1)
    const { sql, params } = pullQueries[0]!
    // global == NULL-scoped rows only; the all-tenant form carries no predicate.
    expect(whereOf(sql)).toContain('"change_log"."tenantScope" is null')
    expect(whereOf(sql)).not.toContain('"change_log"."tenantScope" =')
    expect(params).not.toContain('*')
  })

  it('global sync admin with a real slug gets a tenant-predicated read', async () => {
    mockAuthUser = { id: 'u1', role: 'admin', email: 'admin@example.com' }

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=tenant-a')
    )

    expect(response.status).toBe(200)
    expect(mockFindTenantBySlug).toHaveBeenCalledWith(expect.anything(), 'tenant-a')
    expect(pullQueries).toHaveLength(1)
    expect(whereOf(pullQueries[0]!.sql)).toContain('"change_log"."tenantScope" =')
    expect(pullQueries[0]!.params).toContain('tenant-1')
  })

  it('only a global sync admin with the literal * reaches includeAllTenants', async () => {
    mockAuthUser = { id: 'u1', role: 'admin', email: 'admin@example.com' }

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=*')
    )

    expect(response.status).toBe(200)
    expect(pullQueries).toHaveLength(1)
    // includeAllTenants: true is the ONLY shape whose WHERE has no tenant column.
    expect(whereOf(pullQueries[0]!.sql)).not.toContain('"tenantScope"')
    // The wildcard must never be forwarded as a tenant id into a predicate.
    expect(pullQueries[0]!.params).not.toContain('*')
    // ...and it must not be resolved as a slug (no tenant lookup for '*').
    expect(mockFindTenantBySlug).not.toHaveBeenCalled()
  })

  it('unknown slug is 404 and performs no change_log read', async () => {
    mockAuthUser = { id: 'u1', role: 'admin', email: 'admin@example.com' }
    mockFindTenantBySlug.mockResolvedValueOnce(undefined)

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=nope')
    )

    expect(response.status).toBe(404)
    expect(pullQueries).toHaveLength(0)
  })

  it('a resolved tenant context scopes the read and a slug cannot widen it', async () => {
    mockTenantContext = {
      tenant: { id: 'tenant-ctx', slug: 'tenant-a', name: 'A', status: 'active' },
    }

    const response = await app.handle(
      new Request('http://localhost/api/admin/sync/pull?cursor=0&limit=10&tenantSlug=other')
    )

    expect(response.status).toBe(200)
    // tenantCtx short-circuits the selector: the request cannot select its own scope.
    expect(mockFindTenantBySlug).not.toHaveBeenCalled()
    expect(pullQueries).toHaveLength(1)
    expect(whereOf(pullQueries[0]!.sql)).toContain('"change_log"."tenantScope" =')
    expect(pullQueries[0]!.params).toContain('tenant-ctx')
    expect(pullQueries[0]!.params).not.toContain('tenant-1')
  })
})
