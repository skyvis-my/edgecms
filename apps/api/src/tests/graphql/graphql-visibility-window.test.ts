/**
 * Round-5 lane d1: GraphQL must honour the same public visibility window as
 * /api/public, evaluated at request time.
 *
 * The builder used to filter entries on `status = 'published'` alone, while the
 * REST delivery path (`entriesRepository.findVisibleByCollection`) additionally
 * requires `publishAt` to have arrived and `unpublishAt` not to have passed.
 * Combined with a scheduled-transition failure that leaves a row at
 * `status='published'` past its `unpublishAt`, taken-down and embargoed content
 * stayed enumerable on the unauthenticated `POST /api/graphql`.
 *
 * Runs the REAL SQL engine (test-utils/real-d1 + the actual migrations) so the
 * window predicate is genuine SQL rather than a mock chain: the same seeded rows
 * are read through both delivery paths and the two results must agree.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { execute, parse } from 'graphql'
import { createDb, type Database } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import {
  buildDynamicGraphQLSchema,
  clearGraphQLSchemaCache,
} from '../../graphql/graphql-schema.builder'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const TENANT = 'tenant-d1'
const PAST = '2001-02-03T04:05:06.000Z'
const FUTURE = '2999-01-01T00:00:00.000Z'

const COLLECTION_FIELDS = JSON.stringify([
  { name: 'title', type: 'text', localizable: false },
])

let harness: RealD1Harness
let db: Database

async function seedCollection(opts: {
  id: string
  slug: string
  singleton: boolean
  tenantId?: string
}) {
  await harness.execute(
    `INSERT INTO collections
       (id, name, slug, singleton, fields, defaultLocale, supportedLocales, createdAt, updatedAt, tenantId)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
    [
      opts.id,
      opts.slug,
      opts.slug,
      opts.singleton ? 1 : 0,
      COLLECTION_FIELDS,
      'en',
      JSON.stringify(['en', 'fr']),
      PAST,
      PAST,
      opts.tenantId ?? TENANT,
    ]
  )
}

async function seedEntry(opts: {
  id: string
  collectionId: string
  slug: string
  status: string
  createdAt: string
  publishAt?: string | null
  unpublishAt?: string | null
}) {
  await harness.execute(
    `INSERT INTO entries
       (id, collectionId, slug, status, data, version, createdAt, updatedAt, publish_at, unpublish_at, tenant_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    [
      opts.id,
      opts.collectionId,
      opts.slug,
      opts.status,
      JSON.stringify({ title: opts.id }),
      1,
      opts.createdAt,
      opts.createdAt,
      opts.publishAt ?? null,
      opts.unpublishAt ?? null,
      TENANT,
    ]
  )
}

async function runGraphQL(schema: Awaited<ReturnType<typeof buildDynamicGraphQLSchema>>, source: string) {
  const result = await execute({ schema, document: parse(source) })
  expect(result.errors).toBeUndefined()
  return result.data as Record<string, unknown>
}

beforeEach(async () => {
  clearGraphQLSchemaCache()
  harness = await createRealD1()
  db = createDb(harness.db)

  await seedCollection({ id: 'col-articles', slug: 'articles', singleton: false })
  await seedCollection({ id: 'col-settings', slug: 'site-settings', singleton: true })

  // Genuinely live content — the positive control that keeps the negative
  // assertions below from passing vacuously.
  await seedEntry({
    id: 'e-live',
    collectionId: 'col-articles',
    slug: 'live',
    status: 'published',
    createdAt: '2024-01-03T00:00:00.000Z',
  })
  // status='published' but past its unpublishAt: the lost-transition shape.
  await seedEntry({
    id: 'e-taken-down',
    collectionId: 'col-articles',
    slug: 'taken-down',
    status: 'published',
    createdAt: '2024-01-02T00:00:00.000Z',
    unpublishAt: PAST,
  })
  // status='published' but embargoed behind a future publishAt.
  await seedEntry({
    id: 'e-embargo',
    collectionId: 'col-articles',
    slug: 'embargo',
    status: 'published',
    createdAt: '2024-01-01T00:00:00.000Z',
    publishAt: FUTURE,
  })
  // Singleton row in the same state as the lost-transition case.
  await seedEntry({
    id: 'e-settings-down',
    collectionId: 'col-settings',
    slug: 'site-settings',
    status: 'published',
    createdAt: '2024-01-01T00:00:00.000Z',
    unpublishAt: PAST,
  })
})

afterEach(() => {
  clearGraphQLSchemaCache()
  harness?.close()
})

describe('GraphQL public visibility window (lane d1)', () => {
  it('omits out-of-window entries from the collection list resolver', async () => {
    const schema = await buildDynamicGraphQLSchema(db, TENANT)
    const data = await runGraphQL(schema, '{ articles { id } }')

    const ids = (data.articles as Array<{ id: string }>).map((row) => row.id)
    expect(ids).toContain('e-live')
    expect(ids).not.toContain('e-taken-down')
    expect(ids).not.toContain('e-embargo')
  })

  it('omits out-of-window entries from the single-entry resolvers (id and slug)', async () => {
    const schema = await buildDynamicGraphQLSchema(db, TENANT)

    const byId = await runGraphQL(schema, '{ article(id: "e-taken-down") { id } }')
    expect(byId.article).toBeNull()

    const bySlug = await runGraphQL(schema, '{ article(slug: "taken-down") { id } }')
    expect(bySlug.article).toBeNull()

    const embargoById = await runGraphQL(schema, '{ article(id: "e-embargo") { id } }')
    expect(embargoById.article).toBeNull()

    const embargoBySlug = await runGraphQL(schema, '{ article(slug: "embargo") { id } }')
    expect(embargoBySlug.article).toBeNull()

    // The in-window entry still resolves by both shapes.
    const live = await runGraphQL(schema, '{ article(id: "e-live") { id } }')
    expect(live.article).toEqual({ id: 'e-live' })
  })

  it('omits an out-of-window entry from the singleton resolver', async () => {
    const schema = await buildDynamicGraphQLSchema(db, TENANT)
    const data = await runGraphQL(schema, '{ siteSettings { id } }')
    expect(data.siteSettings).toBeNull()
  })

  it('agrees with the /api/public visibility predicate for the same collection', async () => {
    const schema = await buildDynamicGraphQLSchema(db, TENANT)
    const graphqlIds = (
      (await runGraphQL(schema, '{ articles { id } }')).articles as Array<{ id: string }>
    )
      .map((row) => row.id)
      .sort()

    const { rows: publicRows } = await entriesRepository.findVisibleByCollection(db, {
      collectionId: 'col-articles',
      page: 1,
      perPage: 100,
      skipCount: true,
    })
    const publicIds = publicRows.map((row) => row.id).sort()

    // Both delivery paths must return the identical visible set — this pins the
    // agreement, not just the presence of a filter.
    expect(graphqlIds).toEqual(publicIds)
    expect(publicIds).toEqual(['e-live'])
  })

  it('re-evaluates the window per request instead of trusting the cached schema', async () => {    const schema = await buildDynamicGraphQLSchema(db, TENANT)
    const before = (
      (await runGraphQL(schema, '{ articles { id } }')).articles as Array<{ id: string }>
    ).map((row) => row.id)
    expect(before).toContain('e-live')

    // An operator takes down the live entry. The schema object is cached, so the
    // resolver has to read the window at request time for this to disappear.
    await harness.execute('UPDATE entries SET unpublish_at = ?1 WHERE id = ?2', [PAST, 'e-live'])

    const after = (
      (await runGraphQL(schema, '{ articles { id } }')).articles as Array<{ id: string }>
    ).map((row) => row.id)
    expect(after).not.toContain('e-live')
  })

  it('does not widen tenant scope: another tenant\'s entry stays unreadable', async () => {
    // A second, fully in-window published entry owned by a different tenant.
    await seedCollection({
      id: 'col-articles-b',
      slug: 'articles',
      singleton: false,
      tenantId: 'tenant-other',
    })
    await seedEntry({
      id: 'e-tenant-b',
      collectionId: 'col-articles-b',
      slug: 'live-b',
      status: 'published',
      createdAt: '2024-06-01T00:00:00.000Z',
    })
    await harness.execute('UPDATE entries SET tenant_id = ?1 WHERE id = ?2', [
      'tenant-other',
      'e-tenant-b',
    ])

    clearGraphQLSchemaCache()
    const schema = await buildDynamicGraphQLSchema(db, TENANT)

    // Listed content stays inside the requested tenant.
    const ids = (
      (await runGraphQL(schema, '{ articles { id } }')).articles as Array<{ id: string }>
    ).map((row) => row.id)
    expect(ids).not.toContain('e-tenant-b')

    // The single-entry resolver must not read a foreign tenant's row by id,
    // even though that row is published and inside its own window.
    const foreign = await runGraphQL(schema, '{ article(id: "e-tenant-b") { id } }')
    expect(foreign.article).toBeNull()

    const foreignBySlug = await runGraphQL(schema, '{ article(slug: "live-b") { id } }')
    expect(foreignBySlug.article).toBeNull()
  })
})
