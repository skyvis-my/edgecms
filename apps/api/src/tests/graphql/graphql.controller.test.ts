import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createAccessToken } from '@/auth/jwt'

const JWT_SECRET = 'test-secret-at-least-32-characters-long'
async function bearerToken(): Promise<string> {
  const token = await createAccessToken({ sub: 'user-1', role: 'admin' }, JWT_SECRET)
  return `Bearer ${token}`
}

// Tenant-bound token: playground/introspection on a tenant mount now
// requires an editor+ membership in that tenant (or a token bound to it).
async function tenantBearerToken(): Promise<string> {
  const token = await createAccessToken(
    { sub: 'user-1', role: 'viewer', tid: 'tenant-acme', tsl: 'acme', trl: 'editor' },
    JWT_SECRET
  )
  return `Bearer ${token}`
}

const mockCollectionsRepository = {
  findAll: vi.fn(),
}

const mockEntriesRepository = {
  findAll: vi.fn(),
  findById: vi.fn(),
  findByCollectionAndSlug: vi.fn(),
  // Public visibility read used by every entry resolver (lane d1).
  findVisibleByCollection: vi.fn(),
}

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: mockCollectionsRepository,
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: mockEntriesRepository,
}))

vi.mock('@/tenants/tenant-context', async () => {
  // Computed specifier: query suffix loads the real module beside the
  // mock at runtime without tsc trying to resolve the suffixed path.
  const actual = (await import('@/tenants/tenant-context' + '?actual=1')) as any
  return {
    ...actual,
    resolveRequestMembershipRole: vi.fn(async () => 'editor'),
  }
})

vi.mock('cloudflare:workers', () => ({
  env: {
    DB: {} as D1Database,
    CACHE: {} as KVNamespace,
    MEDIA: {} as R2Bucket,
    JWT_HS256_SECRET: 'test-secret-at-least-32-characters-long',
  },
}))

const { graphqlController } = await import(
  `../../graphql/graphql.controller`
)
const { clearGraphQLSchemaCache } = await import(
  '../../graphql/graphql-schema.builder'
)

describe('GraphQL Controller & GraphiQL Playground', () => {
  const app = new Elysia()
    .use(graphqlController)
    .group('/api/tenants/:tenantSlug', (groupApp) =>
      groupApp
        .derive(({ params }) => ({
          tenant: {
            tenant: { id: `tenant-${params.tenantSlug}`, slug: params.tenantSlug },
            resources: { mode: 'shared' as const },
          },
        }))
        .use(graphqlController)
    )

  beforeEach(() => {
    vi.clearAllMocks()
    clearGraphQLSchemaCache()
  })

  it('gates the anonymous GraphiQL playground render with 401', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        headers: { accept: 'text/html' },
      })
    )

    // The playground is an admin tool: anonymous callers must not reach it.
    expect(response.status).toBe(401)
    const json = (await response.json()) as any
    expect(json.errors[0].message).toContain('Authentication required')
  })

  it('renders interactive GraphiQL HTML playground for authenticated GET', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        headers: { accept: 'text/html', authorization: await bearerToken() },
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('GraphiQL')
    expect(html).toContain('id="graphiql"')
    expect(html).toContain('/api/graphql')
  })

  it('gates anonymous tenant-scoped GraphiQL render with 401', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        headers: { accept: 'text/html' },
      })
    )

    expect(response.status).toBe(401)
    const json = (await response.json()) as any
    expect(json.errors[0].message).toContain('Authentication required')
  })

  it('renders GraphiQL HTML for authenticated tenant-scoped GET', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        headers: { accept: 'text/html', authorization: await tenantBearerToken() },
      })
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const html = await response.text()
    expect(html).toContain('acme')
    expect(html).toContain('id="graphiql"')
  })

  it('gates anonymous introspection with 401 while public delivery stays readable', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ __schema { types { name } } }' }),
      })
    )

    expect(response.status).toBe(401)
    const json = (await response.json()) as any
    expect(json.errors[0].message).toContain('introspection')
  })

  it('executes GraphQL query on POST and returns data', async () => {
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

    const visiblePosts = {
      rows: [
        {
          id: 'post-1',
          slug: 'hello',
          status: 'published',
          collectionId: 'col-posts',
          version: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          data: { title: 'First Post' },
        },
      ],
      total: 1,
    }
    mockEntriesRepository.findAll.mockResolvedValue(visiblePosts)
    mockEntriesRepository.findVisibleByCollection.mockResolvedValue(visiblePosts)

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: '{ posts { id title } }',
        }),
      })
    )

    expect(response.status).toBe(200)
    const json = (await response.json()) as any
    expect(json.data).toEqual({
      posts: [{ id: 'post-1', title: 'First Post' }],
    })
    expect(mockCollectionsRepository.findAll).toHaveBeenCalledWith(expect.anything(), 'tenant-acme')
  })

  it('rejects queries exceeding depth limit of 3 with status 400', async () => {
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

    const deepQuery = `
      query TooDeep {
        posts {
          level1: id
          level2: title
          sub: data {
            nested1: title {
              nested2: value
            }
          }
        }
      }
    `

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: deepQuery }),
      })
    )

    expect(response.status).toBe(400)
    const json = (await response.json()) as any
    expect(json.errors).toBeDefined()
    expect(json.errors[0].message).toContain('depth')
  })

  it('rejects queries with non-existent fields with status 400 and validation error', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([])

    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ nonExistentField }' }),
      })
    )

    expect(response.status).toBe(400)
    const json = (await response.json()) as any
    expect(json.errors).toBeDefined()
    expect(json.errors[0].message).toContain('Cannot query field')
  })

  it('returns status 400 when GET requests application/json without a query parameter', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/graphql', {
        headers: { accept: 'application/json' },
      })
    )

    expect(response.status).toBe(400)
    const json = (await response.json()) as any
    expect(json.errors).toBeDefined()
    expect(json.errors[0].message).toContain('Missing "query" parameter')
  })
  it('does not size-reject a near-cap multibyte query with tiny variables (Content-Length tiers)', async () => {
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
    // ~32K UTF-16 units of CJK comment (~96K raw bytes): valid per the
    // schema maxLength, but a byte threshold scaled from UTF-16 units
    // without the x6 escape allowance falsely rejects it as
    // definitely-too-large before the exact serialized check can run.
    const query = `#${'界'.repeat(32000)}\n{ __typename }`
    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables: {} }),
      })
    )

    expect(response.status).toBe(200)
    const json = (await response.json()) as any
    expect(json.data?.__typename).toBe('Query')
    expect(JSON.stringify(json)).not.toContain('Variables payload exceeds')
  })

  it('rejects oversized variables in the middle Content-Length band', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: '{ __typename }',
          variables: { blob: 'a'.repeat(17_000) },
        }),
      })
    )

    expect(response.status).toBe(400)
    const json = (await response.json()) as any
    expect(json.errors[0].message).toContain('Variables payload exceeds')
  })

  it('rejects oversized variables in the definitely-too-large band without executing', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: '{ __typename }',
          variables: { blob: 'a'.repeat(220_000) },
        }),
      })
    )

    expect(response.status).toBe(400)
    const json = (await response.json()) as any
    expect(json.errors[0].message).toContain('Variables payload exceeds')
  })
})
