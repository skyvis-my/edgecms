/**
 * Fork port of MAIN lane-μ2 Defect 2a: the dynamic GraphQL schema cache must
 * never store a schema whose resolvers closed over a session-bound db handle
 * (x-d1-session read-your-writes), or one request's session would be served to
 * later requests on the same isolate for the TTL window. Session-bound
 * callers instead reuse the plain-built cached schema, with their own db
 * carried by the execution context.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { graphql, type GraphQLSchema } from 'graphql'

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findAll: vi.fn() },
}))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findAll: vi.fn(async () => ({
      rows: [{ id: 'e1', slug: 's1', status: 'published', locale: 'en', data: {} }],
    })),
    // Ticket 41: entry resolvers read through the publish-window query.
    findVisibleByCollection: vi.fn(async () => ({
      rows: [{ id: 'e1', slug: 's1', status: 'published', locale: 'en', data: {} }],
      total: 1,
    })),
    findById: vi.fn(async () => undefined),
    findByCollectionAndSlug: vi.fn(async () => undefined),
  },
}))

const { buildDynamicGraphQLSchema, clearGraphQLSchemaCache, isSessionBoundDb } =
  (await import(`../../graphql/graphql-schema.builder`)) as any
const { getMetric } = (await import('@/observability/metrics')) as any
const { createDb } = (await import('../../database/db')) as any
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'

const collectionsRepo = collectionsRepository as unknown as {
  findAll: ReturnType<typeof vi.fn>
}
const entriesRepo = entriesRepository as unknown as {
  findAll: ReturnType<typeof vi.fn>
  findVisibleByCollection: ReturnType<typeof vi.fn>
}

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

function fakeD1(sessionBound: boolean): { surface: D1Database; state: { sessionApplied: boolean } } {
  const state = { sessionApplied: false }
  const surface: Record<string, unknown> = {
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
  // Real CF shapes: plain bindings declare withSession(); its result is a session surface
  // with getBookmark() and no withSession. `sessionBound` fakes record the call.
  surface.withSession = (bookmark: string) => {
    if (sessionBound) state.sessionApplied = true
    const sessionSurface: Record<string, unknown> = { ...surface, getBookmark: () => bookmark }
    delete sessionSurface.withSession
    return sessionSurface
  }
  return { surface: surface as unknown as D1Database, state }
}

beforeEach(() => {
  vi.clearAllMocks()
  clearGraphQLSchemaCache()
})

describe('session-bound db must never be cached into a shared schema', () => {
  it('detects session-bound handles structurally, fail-safe on unknown shapes', () => {
    const plain = createDb(fakeD1(false).surface)
    const session = createDb(fakeD1(true).surface, { sessionBookmark: 'bm-1' })
    expect(isSessionBoundDb(session)).toBe(true)
    expect(isSessionBoundDb(plain)).toBe(false)
    expect(isSessionBoundDb({})).toBe(true)
    expect(isSessionBoundDb(undefined)).toBe(true)
  })

  it('does not store a session-bound build; the next plain request rebuilds', async () => {
    const dbSession = createDb(fakeD1(true).surface, { sessionBookmark: 'bm-A' })
    const dbPlain = createDb(fakeD1(false).surface)
    collectionsRepo.findAll.mockResolvedValue([makeCollection(1)])
    const before = getMetric('graphql_schema_cache_skipped_total', { reason: 'session_bound_db' })

    const schemaA = (await buildDynamicGraphQLSchema(dbSession, 'tenant-y')) as GraphQLSchema
    const schemaB = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-y')) as GraphQLSchema

    expect(schemaB).not.toBe(schemaA)
    expect(collectionsRepo.findAll).toHaveBeenCalledTimes(2)
    expect(getMetric('graphql_schema_cache_skipped_total', { reason: 'session_bound_db' })).toBe(
      before + 1
    )
  })

  it('still caches an ordinary (non-session) schema', async () => {
    const dbPlain = createDb(fakeD1(false).surface)
    collectionsRepo.findAll.mockResolvedValue([makeCollection(1)])

    const s1 = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-z')) as GraphQLSchema
    const s2 = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-z')) as GraphQLSchema

    expect(s2).toBe(s1)
    expect(collectionsRepo.findAll).toHaveBeenCalledTimes(1)
  })

  it('session-bound caller reuses the plain-built cached schema', async () => {
    const dbPlain = createDb(fakeD1(false).surface)
    const dbSession = createDb(fakeD1(true).surface, { sessionBookmark: 'bm-B' })
    collectionsRepo.findAll.mockResolvedValue([makeCollection(1)])

    const built = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-reuse')) as GraphQLSchema
    const reused = (await buildDynamicGraphQLSchema(dbSession, 'tenant-reuse')) as GraphQLSchema

    expect(reused).toBe(built)
    expect(collectionsRepo.findAll).toHaveBeenCalledTimes(1)
  })

  it('execution context db wins over the builder closure at resolve time', async () => {
    const dbPlain = createDb(fakeD1(false).surface)
    const dbSession = createDb(fakeD1(true).surface, { sessionBookmark: 'bm-C' })
    collectionsRepo.findAll.mockResolvedValue([makeCollection(1)])
    const schema = (await buildDynamicGraphQLSchema(dbPlain, 'tenant-ctx')) as GraphQLSchema
    const listField = Object.keys(schema.getQueryType()!.getFields()).find(
      (name) => !name.startsWith('_')
    )!
    entriesRepo.findVisibleByCollection.mockClear()

    const withContext = await graphql({
      schema,
      source: `{ ${listField} { id } }`,
      contextValue: { db: dbSession },
    })
    expect(withContext.errors).toBeUndefined()
    expect(entriesRepo.findVisibleByCollection.mock.calls[0]?.[0]).toBe(dbSession)

    entriesRepo.findVisibleByCollection.mockClear()
    const withoutContext = await graphql({ schema, source: `{ ${listField} { id } }` })
    expect(withoutContext.errors).toBeUndefined()
    expect(entriesRepo.findVisibleByCollection.mock.calls[0]?.[0]).toBe(dbPlain)
  })
})
