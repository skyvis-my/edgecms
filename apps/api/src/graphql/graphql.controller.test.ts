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

const { graphqlController } = await import('./graphql.controller')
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
    mockResolveActorSessionDetails.mockResolvedValue({ actorId: 'user-1' })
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