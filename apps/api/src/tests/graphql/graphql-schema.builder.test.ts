import { beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  execute,
  Kind,
  parse,
  type ObjectValueNode,
  type ListValueNode,
} from 'graphql'
import { createDb } from '@/database/db'
import {
  buildDynamicGraphQLSchema,
  clearGraphQLSchemaCache,
  GraphQLJSON,
  toGraphQLFieldName,
  toGraphQLTypeName,
} from '../../graphql/graphql-schema.builder'

const mockCollectionsRepo = {
  findAll: vi.fn(),
}

const mockEntriesRepo = {
  findAll: vi.fn(),
  findById: vi.fn(),
  findByCollectionAndSlug: vi.fn(),
  findVisibleByCollection: vi.fn(),
}

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: mockCollectionsRepo,
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: mockEntriesRepo,
}))

// A real plain (non-session) drizzle handle: the builder's cache-store rule
// keys off session-bound detection, and an arbitrary object is fail-safe
// treated as session-bound (never cached) — see schema-cache-session-binding.
const mockDb = createDb({
  prepare: () => ({
    bind() {
      return this
    },
    async all() {
      return { results: [], meta: {} }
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
  // Plain-binding shape: real D1Database declares withSession (its result would carry
  // getBookmark instead). Without this the corrected detector fail-safes to session-bound.
  withSession: () => ({
    prepare: () => ({ bind: () => ({}), all: async () => ({ results: [], meta: {} }) }),
    batch: async () => [],
    getBookmark: () => 'bm',
  }),
} as unknown as D1Database)

describe('graphql-schema.builder', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearGraphQLSchemaCache()
  })

  describe('toGraphQLTypeName', () => {
    it('formats normal slugs into PascalCase', () => {
      expect(toGraphQLTypeName('blog-posts')).toBe('BlogPosts')
      expect(toGraphQLTypeName('article_category')).toBe('ArticleCategory')
    })

    it('prefixes leading numbers with Col_', () => {
      expect(toGraphQLTypeName('123items')).toBe('Col_123items')
    })

    it('falls back to ContentItem for empty or all-special strings', () => {
      expect(toGraphQLTypeName('')).toBe('ContentItem')
      expect(toGraphQLTypeName('---')).toBe('ContentItem')
    })
  })

  describe('toGraphQLFieldName', () => {
    it('formats names into camelCase', () => {
      expect(toGraphQLFieldName('Post Title')).toBe('postTitle')
      expect(toGraphQLFieldName('user_first_name')).toBe('userFirstName')
    })

    it('prefixes leading numbers with f_', () => {
      expect(toGraphQLFieldName('1stPlace')).toBe('f_1stPlace')
    })

    it('falls back to item for empty strings', () => {
      expect(toGraphQLFieldName('')).toBe('item')
      expect(toGraphQLFieldName('!@#')).toBe('item')
    })
  })

  describe('GraphQLJSON scalar', () => {
    it('serialize and parseValue pass value through', () => {
      const obj = { a: 1, b: 'two' }
      expect(GraphQLJSON.serialize(obj)).toBe(obj)
      expect(GraphQLJSON.parseValue(obj)).toBe(obj)
    })

    it('parseLiteral parses all supported AST kinds', () => {
      expect(GraphQLJSON.parseLiteral({ kind: Kind.STRING, value: 'hello' } as any, {})).toBe('hello')
      expect(GraphQLJSON.parseLiteral({ kind: Kind.BOOLEAN, value: true } as any, {})).toBe(true)
      expect(GraphQLJSON.parseLiteral({ kind: Kind.INT, value: '42' } as any, {})).toBe(42)
      expect(GraphQLJSON.parseLiteral({ kind: Kind.FLOAT, value: '3.14' } as any, {})).toBe(3.14)
      expect(GraphQLJSON.parseLiteral({ kind: Kind.NULL } as any, {})).toBeNull()
      expect(GraphQLJSON.parseLiteral({ kind: Kind.VARIABLE, name: { kind: Kind.NAME, value: 'x' } } as any, {})).toBeNull()

      const listNode: ListValueNode = {
        kind: Kind.LIST,
        values: [
          { kind: Kind.STRING, value: 'first' },
          { kind: Kind.INT, value: '2' },
        ],
      }
      expect(GraphQLJSON.parseLiteral(listNode as any, {})).toEqual(['first', 2])

      const objNode: ObjectValueNode = {
        kind: Kind.OBJECT,
        fields: [
          {
            kind: Kind.OBJECT_FIELD,
            name: { kind: Kind.NAME, value: 'key' },
            value: { kind: Kind.STRING, value: 'val' },
          },
        ],
      }
      expect(GraphQLJSON.parseLiteral(objNode as any, {})).toEqual({ key: 'val' })
    })
  })

  describe('buildDynamicGraphQLSchema & query resolution', () => {
    const collections = [
      {
        id: 'col-settings',
        slug: 'site-settings',
        name: 'Site Settings',
        singleton: true,
        defaultLocale: 'en',
        supportedLocales: ['en'],
        fields: [
          { name: 'siteTitle', type: 'text' },
          { name: 'maxUsers', type: 'number' },
          { name: 'isActive', type: 'boolean' },
          { name: 'launchDate', type: 'date' },
          { name: 'metadata', type: 'json' },
          { name: 'tags', type: 'array' },
        ],
      },
      {
        id: 'col-articles',
        slug: 'articles',
        name: 'Articles',
        singleton: false,
        defaultLocale: 'en',
        supportedLocales: ['en', 'fr'],
        fields: [
          { name: 'headline', type: 'text' },
          { name: 'body', type: 'richtext' },
        ],
      },
    ]

    it('builds dynamic schema and uses schema cache', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)

      const schema1 = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      expect(schema1).toBeDefined()
      expect(mockCollectionsRepo.findAll).toHaveBeenCalledTimes(1)

      const schema2 = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      expect(schema2).toBe(schema1)
      expect(mockCollectionsRepo.findAll).toHaveBeenCalledTimes(1)

      clearGraphQLSchemaCache('tenant-1')
      await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      expect(mockCollectionsRepo.findAll).toHaveBeenCalledTimes(2)
    })

    it('executes root meta query (_version and _collections)', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')

      const res = await execute({
        schema,
        document: parse('{ _version, _collections { id name slug singleton } }'),
      })

      expect(res.errors).toBeUndefined()
      expect(res.data?._version).toBeDefined()
      expect(res.data?._collections).toHaveLength(2)
    })

    it('resolves singleton query for published entry', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({
        rows: [
          {
            id: 'e-settings',
            collectionId: 'col-settings',
            status: 'published',
            data: { siteTitle: 'My Edge Site', maxUsers: 100, isActive: true },
          },
        ],
      })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      const res = await execute({
        schema,
        document: parse('{ siteSettings { id siteTitle maxUsers isActive } }'),
      })

      expect(res.errors).toBeUndefined()
      expect(res.data?.siteSettings).toEqual({
        id: 'e-settings',
        siteTitle: 'My Edge Site',
        maxUsers: 100,
        isActive: true,
      })
    })

    it('returns null for singleton query if entry is missing or draft', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({ rows: [] })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      const res = await execute({
        schema,
        document: parse('{ siteSettings { id } }'),
      })

      expect(res.errors).toBeUndefined()
      expect(res.data?.siteSettings).toBeNull()
    })

    it('resolves list and single entry queries for non-singleton collection', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      const mockArticle = {
        id: 'art-1',
        slug: 'first-article',
        collectionId: 'col-articles',
        status: 'published',
        data: { headline: 'Breaking News', body: '<p>Content</p>' },
      }
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({ rows: [mockArticle] })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')

      const listRes = await execute({
        schema,
        document: parse('{ articles { id headline body } }'),
      })
      expect(listRes.errors).toBeUndefined()
      expect(listRes.data?.articles).toHaveLength(1)

      const singleRes = await execute({
        schema,
        document: parse('{ article(slug: "first-article") { id headline } }'),
      })
      expect(singleRes.errors).toBeUndefined()
      expect(singleRes.data?.article).toEqual({ id: 'art-1', headline: 'Breaking News' })

      const idRes = await execute({
        schema,
        document: parse('{ article(id: "art-1") { id headline } }'),
      })
      expect(idRes.errors).toBeUndefined()
      expect(idRes.data?.article).toEqual({ id: 'art-1', headline: 'Breaking News' })
    })

    it('returns null for single entry if not published or missing', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({ rows: [] })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      const res = await execute({
        schema,
        document: parse('{ article(slug: "draft-slug") { id } }'),
      })

      expect(res.errors).toBeUndefined()
      expect(res.data?.article).toBeNull()
    })

    it('routes single/list reads through the publish-window visibility query (ticket 41)', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      // An out-of-window published row (past unpublishAt) is invisible to
      // findVisibleByCollection — the resolvers must not fall back to the
      // unwindowed findById/findByCollectionAndSlug reads.
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({ rows: [] })
      mockEntriesRepo.findById.mockResolvedValue({
        id: 'art-1',
        slug: 'first-article',
        collectionId: 'col-articles',
        status: 'published',
        unpublishAt: '2020-01-01T00:00:00.000Z',
        data: { headline: 'Expired', body: '' },
      })
      mockEntriesRepo.findByCollectionAndSlug.mockResolvedValue({
        id: 'art-1',
        slug: 'first-article',
        collectionId: 'col-articles',
        status: 'published',
        unpublishAt: '2020-01-01T00:00:00.000Z',
        data: { headline: 'Expired', body: '' },
      })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')

      const singleRes = await execute({
        schema,
        document: parse('{ article(slug: "first-article") { id headline } }'),
      })
      expect(singleRes.data?.article).toBeNull()
      expect(mockEntriesRepo.findByCollectionAndSlug).not.toHaveBeenCalled()
      expect(mockEntriesRepo.findById).not.toHaveBeenCalled()

      const listRes = await execute({
        schema,
        document: parse('{ articles { id headline } }'),
      })
      expect(listRes.data?.articles).toEqual([])
      const visibleCalls = mockEntriesRepo.findVisibleByCollection.mock.calls
      const visibleCall = visibleCalls[visibleCalls.length - 1]
      expect(visibleCall?.[1]).toEqual(
        expect.objectContaining({
          collectionId: 'col-articles',
          page: 1,
          perPage: 20,
          skipCount: true,
        })
      )
    })
    // R40 PE-7/PE-28 (MAIN parity): duplicate sanitized type names (a1 vs
    // a-1) and reserved-name slugs (query/collection-meta) must suffix, not
    // throw at schema build; colliding field keys suffix instead of dropping.
    it('suffixes colliding type names and reserved names instead of failing schema build', async () => {
      const col = (slug: string, fields: Array<Record<string, unknown>> = []) => ({
        id: `id-${slug}`,
        slug,
        name: slug,
        singleton: false,
        fields,
        supportedLocales: ['en'],
        defaultLocale: 'en',
      })
      mockCollectionsRepo.findAll.mockResolvedValue([
        col('a1'),
        col('a-1'),
        col('query'),
        col('collection-meta'),
        col('posts', [
          { name: 'author-name', type: 'text' },
          { name: 'authorName', type: 'text' },
        ]),
      ])

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      const typeNames = Object.keys(schema.getTypeMap())
      expect(typeNames).toContain('A1')
      expect(typeNames).toContain('A1_2')
      expect(typeNames).toContain('Query_2')
      expect(typeNames).toContain('CollectionMeta_2')

      const postsType = schema.getType('Posts') as { getFields: () => Record<string, unknown> }
      expect(Object.keys(postsType.getFields())).toContain('authorName')
      expect(Object.keys(postsType.getFields())).toContain('authorName_2')
    })

  })
})
