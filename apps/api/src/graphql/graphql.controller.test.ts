import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockCollectionsRepository = { findAll: vi.fn() }
const mockEntriesRepository = {
  findAll: vi.fn(),
  findById: vi.fn(),
  findByCollectionAndSlug: vi.fn(),
  // Public visibility read used by every entry resolver (lane d1).
  findVisibleByCollection: vi.fn(),
}
const mockResolveActorSessionDetails = vi.fn()

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: mockCollectionsRepository,
}))
vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: mockEntriesRepository,
}))
vi.mock('@/auth/rbac', () => ({
  resolveActorSessionDetails: mockResolveActorSessionDetails,
}))

const JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123456789abcdef'
vi.mock('cloudflare:workers', () => ({
  env: {
    DB: {} as D1Database,
    CACHE: {} as KVNamespace,
    MEDIA: {} as R2Bucket,
    JWT_HS256_SECRET: JWT_SECRET,
  },
}))

const {
  graphqlController,
  GRAPHQL_MAX_QUERY_BYTES,
  GRAPHQL_MAX_VARIABLES_BYTES,
  GRAPHQL_MAX_OPERATION_NAME_BYTES,
} = await import('./graphql.controller')
const { clearGraphQLSchemaCache } = await import('./graphql-schema.builder')
const { createAccessToken } = await import('@/auth/jwt')

describe('GraphiQL + introspection auth gating (regression)', () => {
  const app = new Elysia().use(graphqlController)

  beforeEach(() => {
    vi.clearAllMocks()
    clearGraphQLSchemaCache()
    mockResolveActorSessionDetails.mockResolvedValue({})
    mockCollectionsRepository.findAll.mockResolvedValue([])
  })

  it('rejects anonymous GET GraphiQL render with 401', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/graphql', { headers: { accept: 'text/html' } })
    )
    expect(response.status).toBe(401)
    const json = (await response.json()) as { errors: { message: string }[] }
    expect(json.errors[0]?.message).toContain('Authentication required')
  })

  it('rejects anonymous GET without query (playground fallback) with 401', async () => {
    const response = await app.handle(new Request('http://localhost/api/graphql'))
    expect(response.status).toBe(401)
  })

  it('renders GraphiQL for a session-authenticated request', async () => {
    mockResolveActorSessionDetails.mockResolvedValue({ actorId: 'user-1', actorRole: 'admin' })
    const response = await app.handle(
      new Request('http://localhost/api/graphql', { headers: { accept: 'text/html' } })
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('id="graphiql"')
  })

  it('renders GraphiQL for a valid bearer access token', async () => {
    const token = await createAccessToken({ sub: 'user-1', role: 'admin' }, JWT_SECRET)
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        headers: { accept: 'text/html', authorization: `Bearer ${token}` },
      })
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
  })

  it('rejects anonymous POST introspection with 401', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __schema { types { name } } }' }),
      })
    )
    expect(response.status).toBe(401)
    const json = (await response.json()) as { errors: { message: string }[] }
    expect(json.errors[0]?.message).toContain('introspection')
    // Schema must not even be built for anonymous introspection.
    expect(mockCollectionsRepository.findAll).not.toHaveBeenCalled()
  })

  it('allows authenticated POST introspection', async () => {
    // Global-mount introspection requires an editor+ global role (see
    // canAccessGraphQLIntrospection), matching the session GraphiQL test.
    mockResolveActorSessionDetails.mockResolvedValue({ actorId: 'user-1', actorRole: 'admin' })
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __schema { queryType { name } } }' }),
      })
    )
    expect(response.status).toBe(200)
    const json = (await response.json()) as { data?: { __schema?: { queryType?: { name?: string } } } }
    expect(json.data?.__schema?.queryType?.name).toBe('Query')
  })

  it('keeps anonymous public query delivery working (POST and GET)', async () => {
    const post = await app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ _version }' }),
      })
    )
    expect(post.status).toBe(200)
    const postJson = (await post.json()) as { data?: { _version?: string } }
    expect(typeof postJson.data?._version).toBe('string')

    const get = await app.handle(
      new Request('http://localhost/api/graphql?query=%7B%20_version%20%7D', {
        headers: { accept: 'application/json' },
      })
    )
    expect(get.status).toBe(200)
  })

  it('passes variable values into the D1 complexity guard', async () => {
    // perPage: $n with n=100 multiplies posts by 10; 8 child fields => 18 <= 50,
    // but with maxComplexity exceeded via many aliases the guard must see the
    // coerced variable. Use a query whose literal complexity passes but whose
    // coerced complexity is still under the limit — assert execution succeeds
    // and variables reach the resolver layer.
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-posts',
        name: 'Posts',
        slug: 'posts',
        singleton: false,
        fields: [],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
    ])
    mockEntriesRepository.findAll.mockResolvedValue({ rows: [], total: 0 })
    mockEntriesRepository.findVisibleByCollection.mockResolvedValue({ rows: [], total: 0 })

    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'query ListPosts($n: Int) { posts(perPage: $n) { id } }',
          variables: { n: 5 },
        }),
      })
    )
    expect(response.status).toBe(200)
    // Same contract, now carried by the public-visibility read that lane d1
    // switched the resolvers to: the coerced `perPage` variable must reach the
    // repository rather than being dropped on the way.
    expect(mockEntriesRepository.findVisibleByCollection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ perPage: 5 })
    )
  })
})
// ---------------------------------------------------------------------------
// Lane R6-O: request-payload bounds. These tests pin that an anonymous caller
// cannot hand graphql-js `parse()` / `JSON.parse()` an unbounded string: the
// bound is enforced by Elysia schema validation before the handler runs, and
// a rejection is a GraphQL-shaped 400 that never echoes the rejected payload.
// Fail-first: against the pre-change controller (no maxLength, no exported
// limits) the oversized cases execute as 200 instead of 400, so these tests
// fail.
// ---------------------------------------------------------------------------
describe('GraphQL payload bounds (lane R6-O regression)', () => {
  const app = new Elysia().use(graphqlController)

  beforeEach(() => {
    vi.clearAllMocks()
    clearGraphQLSchemaCache()
    mockResolveActorSessionDetails.mockResolvedValue({})
  })

  /**
   * A syntactically valid GraphQL query whose total length is exactly
   * `targetLength`: a comment line padded with 'x' plus the executable tail.
   * The 'LEAKCANARY' marker lets tests assert the rejected body is not echoed.
   */
  function makeSizedQuery(targetLength: number): string {
    const tail = '{ _version }'
    const header = '# LEAKCANARY'
    const pad = Math.max(0, targetLength - header.length - 1 - tail.length)
    return `${header}${'x'.repeat(pad)}\n${tail}`
  }

  async function postGraphQL(body: unknown): Promise<Response> {
    return app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    )
  }

  async function expectGraphQLErrorShape(response: Response): Promise<string> {
    const text = await response.text()
    const json = JSON.parse(text) as { errors?: { message: string }[] }
    expect(Array.isArray(json.errors)).toBe(true)
    expect(typeof json.errors?.[0]?.message).toBe('string')
    return text
  }

  it('rejects a POST query 1 byte over GRAPHQL_MAX_QUERY_BYTES before parse() (fail-first: was 200)', async () => {
    const response = await postGraphQL({ query: makeSizedQuery(GRAPHQL_MAX_QUERY_BYTES + 1) })
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    // Rejection body is a short fixed message, never the attacker payload.
    expect(text.length).toBeLessThan(4096)
    expect(text).not.toContain('x'.repeat(64))
    expect(text).not.toContain('LEAKCANARY')
  })

  it('rejects a 1 MiB POST query at the boundary instead of parsing it (fail-first: was 200)', async () => {
    const response = await postGraphQL({ query: makeSizedQuery(1024 * 1024) })
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    expect(text.length).toBeLessThan(4096)
    expect(text).not.toContain('x'.repeat(64))
  })

  it('accepts a POST query at exactly the limit (boundary is inclusive, real callers unaffected)', async () => {
    const query = makeSizedQuery(GRAPHQL_MAX_QUERY_BYTES)
    expect(query.length).toBe(GRAPHQL_MAX_QUERY_BYTES)
    const response = await postGraphQL({ query })
    expect(response.status).toBe(200)
    const json = (await response.json()) as { data?: { _version?: string } }
    expect(typeof json.data?._version).toBe('string')
  })

  it('rejects an oversized POST variables payload (fail-first: was 200)', async () => {
    const response = await postGraphQL({
      query: '{ _version }',
      variables: { blob: 'y'.repeat(GRAPHQL_MAX_VARIABLES_BYTES + 64) },
    })
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    expect(text).not.toContain('y'.repeat(64))
  })

  it('rejects an oversized GET variables string before JSON.parse (fail-first: was 200)', async () => {
    const variables = JSON.stringify({ k: 'z'.repeat(GRAPHQL_MAX_VARIABLES_BYTES) })
    const url = `http://localhost/api/graphql?query=%7B%20_version%20%7D&variables=${encodeURIComponent(variables)}`
    const response = await app.handle(
      new Request(url, { headers: { accept: 'application/json' } })
    )
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    expect(text).not.toContain('z'.repeat(64))
  })

  it('rejects an oversized POST operationName (fail-first: was 200)', async () => {
    const operationName = 'n'.repeat(GRAPHQL_MAX_OPERATION_NAME_BYTES + 1)
    const response = await postGraphQL({
      query: `query ${operationName} { _version }`,
      operationName,
    })
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    expect(text).not.toContain('n'.repeat(64))
  })

  it('rejects an oversized GET query parameter with GraphQL-shaped 400, not a leaked 422/500', async () => {
    const url = `http://localhost/api/graphql?query=${encodeURIComponent(makeSizedQuery(GRAPHQL_MAX_QUERY_BYTES + 1))}`
    const response = await app.handle(
      new Request(url, { headers: { accept: 'application/json' } })
    )
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    expect(text.length).toBeLessThan(4096)
    expect(text).not.toContain('x'.repeat(64))
  })

  it('rejects a body that fails validation (missing query) without echoing payload (pre-change leaked it)', async () => {
    const response = await postGraphQL({ nope: 'q'.repeat(4096) })
    expect(response.status).toBe(400)
    const text = await expectGraphQLErrorShape(response)
    expect(text).not.toContain('q'.repeat(64))
  })

  it('still renders the GraphiQL playground for authenticated GET with no query param', async () => {
    mockResolveActorSessionDetails.mockResolvedValue({ actorId: 'user-1', actorRole: 'admin' })
    const response = await app.handle(
      new Request('http://localhost/api/graphql', { headers: { accept: 'text/html' } })
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await response.text()).toContain('id="graphiql"')
  })

  it('still renders the playground for authenticated GET with a bounded query param (query stays optional)', async () => {
    mockResolveActorSessionDetails.mockResolvedValue({ actorId: 'user-1', actorRole: 'admin' })
    const response = await app.handle(
      new Request('http://localhost/api/graphql?query=%7B%20_version%20%7D', {
        headers: { accept: 'text/html' },
      })
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await response.text()).toContain('id="graphiql"')
  })

  it('rejects over-depth queries before any schema build or D1 read (guard runs first)', async () => {
    // If the guard let the query through, schema build would hit the
    // collections repository; entry resolvers would hit the entries repo.
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-posts',
        name: 'Posts',
        slug: 'posts',
        singleton: false,
        fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
    ])
    mockEntriesRepository.findVisibleByCollection.mockResolvedValue({ rows: [], total: 0 })

    const deepQuery = 'query TooDeep { posts { author { profile { bio } } } }'
    const response = await postGraphQL({ query: deepQuery })
    expect(response.status).toBe(400)
    const json = (await response.json()) as { errors?: { message?: string }[] }
    expect(json.errors?.[0]?.message).toContain('depth')
    // No schema build (repository read) and no resolver execution: guards run
    // before buildDynamicGraphQLSchema/execute in executeGraphQLQuery.
    expect(mockCollectionsRepository.findAll).not.toHaveBeenCalled()
    expect(mockEntriesRepository.findAll).not.toHaveBeenCalled()
    expect(mockEntriesRepository.findVisibleByCollection).not.toHaveBeenCalled()
  })

  it('rejects over-complexity queries before any schema build or D1 read', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([])
    const fields = Array.from({ length: 60 }, (_, i) => `f${i}`).join(' ')
    const response = await postGraphQL({ query: `{ posts { ${fields} } }` })
    expect(response.status).toBe(400)
    const json = (await response.json()) as { errors?: { message?: string }[] }
    expect(json.errors?.[0]?.message).toContain('complexity')
    expect(mockCollectionsRepository.findAll).not.toHaveBeenCalled()
    expect(mockEntriesRepository.findVisibleByCollection).not.toHaveBeenCalled()
  })
})
