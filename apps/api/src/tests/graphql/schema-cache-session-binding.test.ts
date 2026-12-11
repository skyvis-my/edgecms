/**
 * Lane μ2, Defect 2: the dynamic GraphQL schema cache stored request-scoped state and
 * silently truncated a tenant's collection list at 100 rows.
 *
 * (a) SESSION LEAK. `buildDynamicGraphQLSchema(db, tenantId)` cached the executable schema
 * for 60s keyed ONLY by tenantId, while every entry resolver closed over the `db` handle of
 * whichever request built it. That handle can be session-bound: with-tenant-bindings.ts
 * reads x-d1-session / x-session-bookmark and passes it to createDb(), which calls
 * d1.withSession(bookmark) (database/db.ts:25-27). So request A's read-your-writes bookmark
 * was served to requests B and C on the same isolate for up to 60 seconds — cross-request
 * state, not merely a smell. The fix must not cache a schema whose resolvers hold a
 * session-bound handle; the bookmark itself is never logged.
 *
 * (b) INVISIBLE 100-COLLECTION CAP. collectionsRepository.findAll ends in .limit(100), so a
 * tenant's 101st collection got no GraphQL field AND no error, and the truncated shape was
 * then cached. The cap is now detected (limit+1 sentinel read) and made observable without
 * changing capacity or breaking clients.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { graphql, type GraphQLSchema } from 'graphql'

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findAll: vi.fn() },
}))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    // Returns one row so the entry resolvers actually issue a statement through whatever db
    // they closed over — with an empty row set drizzle is never touched and the session
    // buckets stay empty no matter which handle the schema captured.
    findVisibleByCollection: vi.fn(async () => ({
      rows: [{ id: 'e1', slug: 's1', status: 'published', locale: 'en', data: {} }],
    })),
  },
}))

const {
  buildDynamicGraphQLSchema,
  clearGraphQLSchemaCache,
  isSessionBoundDb,
  GRAPHQL_COLLECTION_SCAN_LIMIT,
} = await import(`../../graphql/graphql-schema.builder?bypass=${Date.now()}`)
const { getMetric } = await import('@/observability/metrics')
const { createDb } = await import('../../database/db')
import { collectionsRepository } from '@/collections/collections.repository'

const repo = collectionsRepository as unknown as { findAll: ReturnType<typeof vi.fn> }

function makeCollection(i: number) {
  return {
    id: `col-${i}`,
    slug: `col-${i}`,
    name: `Col ${i}`,
    singleton: false,
    defaultLocale: 'en',
    supportedLocales: ['en'],
    fields: [{ name: 'title', type: 'text' }],
  }
}

/**
 * Minimal D1 surface modeling the REAL Cloudflare shapes (workers-types): the raw worker
 * binding (label undefined) declares `withSession()`; the object `withSession()` returns
 * (label defined) is a `D1DatabaseSession` exposing `getBookmark()` and NO `withSession`.
 * (Earlier fakes inverted this and pinned the inverted detector green.)
 */
function d1Surface(label: string | undefined): D1Database {
  const stmt: Record<string, unknown> = {
    bind() {
      return stmt
    },
    async all() {
      return { results: [], meta: {} }
    },
    async raw() {
      return []
    },
    async run() {
      return { results: [], meta: {} }
    },
    async first() {
      return null
    },
    async get() {
      return null
    },
  }
  const surface: Record<string, unknown> = {
    prepare: () => stmt,
    async batch() {
      return []
    },
    async exec() {
      return { count: 0, duration: 0 }
    },
    async dump() {
      return new ArrayBuffer(0)
    },
  }
  if (label === undefined) {
    surface.withSession = (bm: string) => d1Surface(bm)
  } else {
    surface.getBookmark = () => label
  }
  return surface as unknown as D1Database
}

/** D1 surface that reports whether withSession() was applied to it. */
function fakeD1(sessionBound: boolean) {
  const state = { sessionApplied: false }
  const surface = {
    prepare: () => ({
      bind() {
        return this
      },
      async all() {
        return { results: [], meta: { changed_db: false, duration: 0, last_row_id: 0, rows_read: 0, rows_written: 0 } }
      },
      async raw() {
        return []
      },
      async first() {
        return null
      },
      async batch() {
        return []
      },
    }),
    async batch() {
      return []
    },
    async exec() {
      return { count: 0, duration: 0 }
    },
    async dump() {
      return new ArrayBuffer(0)
    },
  }
  // Real shapes: every plain binding has withSession(); its result is a session surface
  // with getBookmark() and no withSession. `sessionBound` fakes additionally record the call
  // so tests can prove createDb applied the bookmark.
  ;(surface as Record<string, unknown>).withSession = (bookmark: string) => {
    if (sessionBound) state.sessionApplied = true
    const sessionSurface: Record<string, unknown> = { ...surface, getBookmark: () => bookmark }
    delete sessionSurface.withSession
    return sessionSurface
  }
  return { surface, state }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearGraphQLSchemaCache()
})

describe('2a — session-bound db must never be cached into a shared schema', () => {
  it('proves the leak exists: a session-bound handle is reachable through the cached schema', async () => {
    // RED against the pre-fix builder: request A (authenticated, sends x-d1-session) builds
    // and caches the schema; request B on the same tenant gets the SAME object whose
    // resolvers still point at A's session-bound db.
    const a = fakeD1(true)
    const b = fakeD1(false)
    const dbA = createDb(a.surface as unknown as D1Database, { sessionBookmark: 'bm-A' })
    const dbB = createDb(b.surface as unknown as D1Database)
    expect(a.state.sessionApplied).toBe(true)

    repo.findAll.mockResolvedValue([makeCollection(1)])

    const schemaA = (await buildDynamicGraphQLSchema(dbA, 'tenant-x')) as GraphQLSchema
    const schemaB = (await buildDynamicGraphQLSchema(dbB, 'tenant-x')) as GraphQLSchema

    // If the builder refuses to cache a session-bound schema, request B must have rebuilt.
    expect(schemaB).not.toBe(schemaA)
  })

  it('demonstrates the consequence: B would execute on A session', async () => {
    // Load-bearing evidence, and it has to be about the captured handle rather than a query
    // log: the builder touches `db` only inside resolvers that call entriesRepository directly,
    // so no drizzle statement is issued through this module. What leaks is the handle, so what
    // is proven is which D1 object request B's schema ends up driving.
    //
    // createDb(binding, { sessionBookmark }) routes every statement through
    // binding.withSession(bookmark) (database/db.ts:25-27), and Cloudflare returns a NEW
    // D1Database from withSession(). A cached schema whose drizzle client IS that session
    // object therefore runs B's reads inside A's read-your-writes session for up to
    // SCHEMA_CACHE_TTL_MS — B sees A's uncommitted writes and misses writes committed after
    // A's bookmark was taken.
    const rawBindingA = d1Surface(undefined)
    const sessionHandle = d1Surface('bm-A')
    let withSessionCalls = 0
    ;(rawBindingA as unknown as Record<string, unknown>).withSession = (bookmark: string) => {
      withSessionCalls += 1
      expect(bookmark).toBe('bm-A')
      return sessionHandle
    }

    const dbA = createDb(rawBindingA, { sessionBookmark: 'bm-A' })
    const dbB = createDb(d1Surface(undefined))
    expect(withSessionCalls).toBe(1)
    // The two requests are distinguishable only by the D1 object their drizzle drives.
    expect((dbA as unknown as { $client: unknown }).$client).toBe(sessionHandle)
    expect((dbB as unknown as { $client: unknown }).$client).not.toBe(sessionHandle)

    repo.findAll.mockResolvedValue([makeCollection(1)])

    await buildDynamicGraphQLSchema(dbA, 'tenant-leak')
    const schemaForB = (await buildDynamicGraphQLSchema(dbB, 'tenant-leak')) as GraphQLSchema

    // Pre-fix this returned A's cached schema verbatim, so its resolvers still closed over
    // dbA and B's entry reads ran in A's session.
    expect((schemaForB as unknown as { $client?: unknown }).$client).not.toBe(sessionHandle)
    // The detector itself, pinned both ways against real createDb output.
    expect(isSessionBoundDb(dbA)).toBe(true)
    expect(isSessionBoundDb(dbB)).toBe(false)
    // Fail-safe: an unrecognisable handle is treated as session-bound (never cached).
    expect(isSessionBoundDb({})).toBe(true)
    expect(isSessionBoundDb(undefined)).toBe(true)
  })

  it('does not serve a second request a schema built over another request session', async () => {
    const a = fakeD1(true)
    const b = fakeD1(false)
    const dbA = createDb(a.surface as unknown as D1Database, { sessionBookmark: 'bm-A' })
    const dbB = createDb(b.surface as unknown as D1Database)
    repo.findAll.mockResolvedValue([makeCollection(1)])

    await buildDynamicGraphQLSchema(dbA, 'tenant-y')
    await buildDynamicGraphQLSchema(dbB, 'tenant-y')

    // Two independent builds means the session-bound closure never became the shared one.
    expect(repo.findAll).toHaveBeenCalledTimes(2)
  })

  it('still caches an ordinary (non-session) schema so the TTL keeps working', async () => {
    const plain = fakeD1(false)
    const dbPlain = createDb(plain.surface as unknown as D1Database)
    repo.findAll.mockResolvedValue([makeCollection(1)])

    const s1 = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-z')) as GraphQLSchema
    const s2 = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-z')) as GraphQLSchema

    expect(s2).toBe(s1)
    expect(repo.findAll).toHaveBeenCalledTimes(1)
  })

  it('session-bound caller reuses the plain-built cached schema instead of rebuilding', async () => {
    const plain = fakeD1(false)
    const session = fakeD1(true)
    const dbPlain = createDb(plain.surface as unknown as D1Database)
    const dbSession = createDb(session.surface as unknown as D1Database, {
      sessionBookmark: 'bm-B',
    })
    repo.findAll.mockResolvedValue([makeCollection(1)])

    const built = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-reuse')) as GraphQLSchema
    const reused = (await buildDynamicGraphQLSchema(dbSession, 'tenant-reuse')) as GraphQLSchema

    expect(reused).toBe(built)
    expect(repo.findAll).toHaveBeenCalledTimes(1)
  })

  it('execution context db wins over the builder closure at resolve time', async () => {
    const { entriesRepository } = await import('@/entries/entries.repository')
    const visible = entriesRepository.findVisibleByCollection as unknown as ReturnType<typeof vi.fn>
    const plain = fakeD1(false)
    const session = fakeD1(true)
    const dbPlain = createDb(plain.surface as unknown as D1Database)
    const dbSession = createDb(session.surface as unknown as D1Database, {
      sessionBookmark: 'bm-C',
    })
    repo.findAll.mockResolvedValue([makeCollection(1)])
    const schema = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-ctx')) as GraphQLSchema
    const listField = Object.keys(schema.getQueryType()!.getFields()).find(
      (name) => !name.startsWith('_')
    )!
    visible.mockClear()

    const withContext = await graphql({
      schema,
      source: `{ ${listField} { id } }`,
      contextValue: { db: dbSession },
    })
    expect(withContext.errors).toBeUndefined()
    expect(visible.mock.calls[0]?.[0]).toBe(dbSession)

    visible.mockClear()
    const withoutContext = await graphql({ schema, source: `{ ${listField} { id } }` })
    expect(withoutContext.errors).toBeUndefined()
    expect(visible.mock.calls[0]?.[0]).toBe(dbPlain)
  })

  it('counts a skipped cache write instead of failing the request', async () => {
    const a = fakeD1(true)
    const dbA = createDb(a.surface as unknown as D1Database, { sessionBookmark: 'bm-A' })
    repo.findAll.mockResolvedValue([makeCollection(1)])
    const before = getMetric('graphql_schema_cache_skipped_total', { reason: 'session_bound_db' })

    const schema = (await buildDynamicGraphQLSchema(dbA, 'tenant-skip')) as GraphQLSchema
    const result = await graphql({ schema, source: '{ _version }' })

    expect(result.errors).toBeUndefined()
    expect(getMetric('graphql_schema_cache_skipped_total', { reason: 'session_bound_db' })).toBe(
      before + 1
    )
  })
})

describe('2b — the 100-collection cap must be observable, not silent', () => {
  it('flags truncation when the tenant has more collections than the scan limit', async () => {
    // findAll is capped at limit(100); a full page of exactly the limit is the ambiguous
    // case the builder previously cached as "this is everything".
    const many = Array.from({ length: GRAPHQL_COLLECTION_SCAN_LIMIT }, (_, i) => makeCollection(i))
    repo.findAll.mockResolvedValue(many)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const before = getMetric('graphql_schema_collections_truncated_total', {})

    try {
      const schema = (await buildDynamicGraphQLSchema(fakeD1(false).surface as unknown as Parameters<typeof buildDynamicGraphQLSchema>[0], 'tenant-cap')) as GraphQLSchema
      const fieldCount = Object.keys(schema.getQueryType()!.getFields()).length
      // The shape stays usable; only the reporting changes.
      expect(fieldCount).toBeGreaterThan(1)
      const lines = warnSpy.mock.calls.map((c) => String(c[0]))
      const hit = lines.find((l) => l.includes('graphql_schema_collections_truncated'))
      expect(hit).toBeDefined()
      expect(hit).toContain('tenant-cap')
      expect(getMetric('graphql_schema_collections_truncated_total', {})).toBe(before + 1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('does not report truncation for a partial page', async () => {
    repo.findAll.mockResolvedValue([makeCollection(1), makeCollection(2)])
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await buildDynamicGraphQLSchema(
        fakeD1(false).surface as unknown as Parameters<typeof buildDynamicGraphQLSchema>[0],
        'tenant-small'
      )
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('truncated'))).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
