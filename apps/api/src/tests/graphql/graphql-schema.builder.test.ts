import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { execute, parse } from 'graphql'
import {
  buildDynamicGraphQLSchema,
  clearGraphQLSchemaCache,
  toGraphQLFieldName,
  toGraphQLTypeName,
} from '@/graphql/graphql-schema.builder'
import type { Database } from '@/database/db'

const mockCollectionsRepository = {
  findAll: vi.fn(),
}

const mockEntriesRepository = {
  findAll: vi.fn(),
  findById: vi.fn(),
  findByCollectionAndSlug: vi.fn(),
}

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: mockCollectionsRepository,
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: mockEntriesRepository,
}))

describe('GraphQL Schema Builder', () => {
  const mockDb = {} as unknown as Database

  beforeEach(() => {
    vi.clearAllMocks()
    clearGraphQLSchemaCache()
  })

  it('sanitizes type names and field names to valid GraphQL identifiers', () => {
    expect(toGraphQLTypeName('blog-posts')).toBe('BlogPosts')
    expect(toGraphQLTypeName('site_settings')).toBe('SiteSettings')
    expect(toGraphQLTypeName('2024-posts')).toBe('Col_2024Posts')
    expect(toGraphQLFieldName('blog-posts')).toBe('blogPosts')
    expect(toGraphQLFieldName('site_settings')).toBe('siteSettings')
    expect(toGraphQLFieldName('3d_models')).toBe('f_3dModels')
  })

  it('builds dynamic schema from collections definitions and executes query', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-1',
        name: 'Posts',
        slug: 'posts',
        singleton: false,
        fields: [
          { name: 'title', type: 'text', required: true, localizable: true },
          { name: 'views', type: 'number', required: false, localizable: false },
          { name: 'isFeatured', type: 'boolean', required: false, localizable: false },
        ],
        supportedLocales: ['en', 'fr'],
        defaultLocale: 'en',
      },
    ])

    mockEntriesRepository.findAll.mockResolvedValue({
      rows: [
        {
          id: 'entry-1',
          slug: 'first-post',
          status: 'published',
          collectionId: 'col-1',
          version: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          data: {
            title: { en: 'Hello World', fr: 'Bonjour le monde' },
            views: 42,
            isFeatured: true,
          },
        },
      ],
      total: 1,
    })

    const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-test')
    expect(schema).toBeDefined()

    const query = `
      query GetPosts {
        posts(locale: "en") {
          id
          slug
          title
          views
          isFeatured
        }
      }
    `
    const doc = parse(query)
    const result = await execute({ schema, document: doc })

    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual({
      posts: [
        {
          id: 'entry-1',
          slug: 'first-post',
          title: 'Hello World',
          views: 42,
          isFeatured: true,
        },
      ],
    })
  })

  it('resolves singleton collection correctly', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-settings',
        name: 'Site Settings',
        slug: 'site_settings',
        singleton: true,
        fields: [
          { name: 'siteTitle', type: 'text', required: true, localizable: false },
        ],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
    ])

    mockEntriesRepository.findAll.mockResolvedValue({
      rows: [
        {
          id: 'entry-settings',
          slug: 'site-settings',
          status: 'published',
          collectionId: 'col-settings',
          version: 1,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          data: {
            siteTitle: 'My EdgeCMS Site',
          },
        },
      ],
      total: 1,
    })

    const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-test')

    const query = `
      query GetSettings {
        siteSettings {
          id
          siteTitle
        }
      }
    `
    const doc = parse(query)
    const result = await execute({ schema, document: doc })

    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual({
      siteSettings: {
        id: 'entry-settings',
        siteTitle: 'My EdgeCMS Site',
      },
    })
  })

  it('filters out draft entries in single entry queries', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-articles',
        name: 'Articles',
        slug: 'articles',
        singleton: false,
        fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
    ])

    // findById returns a draft entry
    mockEntriesRepository.findById.mockResolvedValue({
      id: 'art-draft',
      slug: 'draft-article',
      status: 'draft',
      collectionId: 'col-articles',
      data: { title: 'Unpublished Draft' },
    })

    const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-test')
    const query = `
      query GetDraftArticle {
        article(id: "art-draft") {
          id
          title
        }
      }
    `
    const doc = parse(query)
    const result = await execute({ schema, document: doc })

    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual({
      article: null,
    })
  })

  it('handles field collisions between collections gracefully without throwing', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-1',
        name: 'Post',
        slug: 'post',
        singleton: false,
        fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
      {
        id: 'col-2',
        name: 'Posts',
        slug: 'posts',
        singleton: false,
        fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
    ])

    const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-collision')
    expect(schema).toBeDefined()
    const queryType = schema.getQueryType()
    expect(queryType).toBeDefined()
    const fields = Object.keys(queryType!.getFields())
    expect(fields).toContain('post')
    expect(fields).toContain('posts')
    expect(fields.some((f) => f.startsWith('posts_') || f.startsWith('post_'))).toBe(true)
  })

  it('builds valid schema when collection slug or field names begin with a digit', async () => {
    mockCollectionsRepository.findAll.mockResolvedValue([
      {
        id: 'col-2024',
        name: '2024 Archive',
        slug: '2024-archive',
        singleton: false,
        fields: [{ name: '3dAssetUrl', type: 'text', required: false, localizable: false }],
        supportedLocales: ['en'],
        defaultLocale: 'en',
      },
    ])

    const schema = await buildDynamicGraphQLSchema(mockDb, 'tenant-numeric')
    expect(schema).toBeDefined()
    const queryType = schema.getQueryType()
    expect(queryType).toBeDefined()
    const fields = Object.keys(queryType!.getFields())
    expect(fields).toContain('f_2024Archives')
  })
})
