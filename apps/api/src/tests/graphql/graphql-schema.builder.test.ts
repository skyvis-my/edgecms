import { beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  execute,
  Kind,
  parse,
  type ObjectValueNode,
  type ListValueNode,
} from 'graphql'
import type { Database } from '@/database/db'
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
  // Round-5 lane d1: the entry resolvers now read through the same public
  // visibility predicate as /api/public, so the double has to carry it.
  // `findVisibleByCollection` returns ONLY publicly-visible rows (status in
  // publicEntryStatuses AND inside the publish/unpublish window); an entry that
  // is draft, out-of-window or taken down comes back as an empty row set.
  findVisibleByCollection: vi.fn(),
}

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: mockCollectionsRepo,
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: mockEntriesRepo,
}))

const mockDb = {} as Database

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

    it('caches a session-free schema and re-fetches after invalidation', async () => {
      // The builder treats an unrecognisable handle as session-bound (never cached), so this
      // TTL suite installs a PLAIN-shaped client: real D1Database has withSession, no
      // getBookmark. The session-bound case has its own suite
      // (tests/graphql/schema-cache-session-binding.test.ts) where the distinction matters.
      const d1 = {
        prepare: () => ({}),
        batch: async () => [],
        exec: async () => ({}),
        dump: async () => new ArrayBuffer(0),
        withSession: () => ({ prepare: () => ({}), batch: async () => [], getBookmark: () => 'bm' }),
      }
      ;(mockDb as unknown as { $client: unknown }).$client = d1

      mockCollectionsRepo.findAll.mockResolvedValue(collections)

      const schema1 = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      expect(schema1).toBeDefined()
      expect(mockCollectionsRepo.findAll).toHaveBeenCalledTimes(1)

      // Second call uses cache
      const schema2 = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      expect(schema2).toBe(schema1)
      expect(mockCollectionsRepo.findAll).toHaveBeenCalledTimes(1)

      // Clearing cache re-fetches
      clearGraphQLSchemaCache('tenant-1')
      await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      expect(mockCollectionsRepo.findAll).toHaveBeenCalledTimes(2)
    })

    it('does not advertise list arguments the resolver ignores', async () => {
      // A GraphQL argument that the resolver never reads is a contract lie: the
      // server answers 200 with default ordering, so the client cannot tell that
      // its `sort` was discarded. The builder declared `sort` and dropped it on
      // the floor (findVisibleByCollection is called without an orderByClause),
      // so it is removed from the schema instead of being silently accepted.
      // Ordering returns as a documented feature only when it is wired to the
      // same field whitelist the REST public path uses -- not as a second rule.
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')

      // Slug 'articles' already ends in 's', so the plural (list) field keeps the
      // bare name and the singular becomes 'article'.
      const listField = schema.getQueryType()?.getFields().articles
      expect(listField).toBeDefined()

      const argNames = (listField?.args ?? []).map((arg) => arg.name).sort()
      expect(argNames).not.toContain('sort')
      // Positive control: the arguments the resolver genuinely honours stay.
      expect(argNames).toEqual(['locale', 'page', 'perPage'])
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
      const singletonRow = {
        id: 'e-settings',
        collectionId: 'col-settings',
        status: 'published',
        data: { siteTitle: 'My Edge Site', maxUsers: 100, isActive: true },
      }
      mockEntriesRepo.findAll.mockResolvedValue({ rows: [singletonRow] })
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({
        rows: [singletonRow],
        total: 1,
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
      mockEntriesRepo.findAll.mockResolvedValue({ rows: [] })
      // A draft (or out-of-window) entry is filtered by the repository, so the
      // visible read yields no rows and the resolver must surface null.
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({ rows: [], total: 0 })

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
      mockEntriesRepo.findAll.mockResolvedValue({ rows: [mockArticle] })
      mockEntriesRepo.findByCollectionAndSlug.mockResolvedValue(mockArticle)
      mockEntriesRepo.findById.mockResolvedValue(mockArticle)
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({
        rows: [mockArticle],
        total: 1,
      })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')

      // Test list query
      const listRes = await execute({
        schema,
        document: parse('{ articles { id headline body } }'),
      })
      expect(listRes.errors).toBeUndefined()
      expect(listRes.data?.articles).toHaveLength(1)

      // Test single entry by slug query
      const singleRes = await execute({
        schema,
        document: parse('{ article(slug: "first-article") { id headline } }'),
      })
      expect(singleRes.errors).toBeUndefined()
      expect(singleRes.data?.article).toEqual({ id: 'art-1', headline: 'Breaking News' })

      // Test single entry by id query
      const idRes = await execute({
        schema,
        document: parse('{ article(id: "art-1") { id headline } }'),
      })
      expect(idRes.errors).toBeUndefined()
      expect(idRes.data?.article).toEqual({ id: 'art-1', headline: 'Breaking News' })
    })

    it('returns null for single entry if not published or missing', async () => {
      mockCollectionsRepo.findAll.mockResolvedValue(collections)
      mockEntriesRepo.findByCollectionAndSlug.mockResolvedValue({
        id: 'draft-1',
        status: 'draft',
      })
      // The single-entry resolver no longer re-checks `status` in the builder:
      // it asks the repository for the publicly-visible row, and a draft (or an
      // entry outside its publish/unpublish window) is not one. Real filtering
      // is pinned in graphql-visibility-window.test.ts against live SQL.
      mockEntriesRepo.findVisibleByCollection.mockResolvedValue({ rows: [], total: 0 })

      const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-1')
      const res = await execute({
        schema,
        document: parse('{ article(slug: "draft-slug") { id } }'),
      })

      expect(res.errors).toBeUndefined()
      expect(res.data?.article).toBeNull()
    })
  })
})
