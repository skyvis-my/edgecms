/**
 * R3 lane r3-entries-snapshot — defects D1 + D2.
 *
 * D1 (LIVE): round 2 documented (entries.service.ts:20-28) that Drizzle 0.45 wraps
 * driver failures so `err.message` is only "Failed query: <sql>\nparams: <params>" and
 * the SQLite text lives on `cause`, then added `collectErrorText` (:29). Two call sites
 * were never migrated and still gate on `err.message` — `create()` (:803) and
 * `duplicate()` (:1312) — so both DUPLICATE_SLUG branches are dead: a raced slug
 * collision re-throws and surfaces as a 500.
 *
 * Verified real shapes (apps/api/test-utils/real-d1.ts, libsql backend, drizzle 0.45.4):
 *   single statement -> DrizzleQueryError{ message: 'Failed query: insert into "entries" …
 *                          params: e9,c1,taken,draft,{}', cause: LibsqlError{
 *                          'SQLITE_CONSTRAINT: UNIQUE constraint failed: entries.collectionId, entries.slug' } }
 *   db.batch()       -> no Drizzle wrapping (drizzle-orm/d1/session.js:35-53 does not wrap);
 *                        LibsqlBatchError{ 'SQLITE_CONSTRAINT: UNIQUE constraint failed: …' }
 *
 * D2 (LIVE): `isSnapshotUniqueViolation` (:48) matches any text merely CONTAINING
 * `entry_versions`, while `isSlugUniqueViolation` (:53) requires its ABSENCE. Drizzle's
 * "Failed query:" text embeds the bound `params`, which include the caller's `data` JSON
 * — so a payload that mentions `entry_versions` (e.g. a changelog field describing that
 * table) turns a real entries slug collision into a 409 VERSION_CONFLICT.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { createDb } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { asMockedObj } from '../../test-utils/typed-mock'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'

vi.mock('./entries.repository', () => ({
  entriesRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findByCollectionAndSlug: vi.fn(),
    findSlugsByPrefix: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateWithVersion: vi.fn(),
    deleteById: vi.fn(),
    createVersion: vi.fn(),
    findVersions: vi.fn(),
  },
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findAll: vi.fn(),
    findById: vi.fn(),
    findBySlug: vi.fn(),
    findBySlugs: vi.fn(),
    findByIds: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
  },
}))

import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from './entries.repository'
import { entriesService } from './entries.service'

const mockEntriesRepo = asMockedObj(entriesRepository)
const mockCollectionsRepo = asMockedObj(collectionsRepository)

/**
 * Exactly what drizzle 0.45.4 throws for a single-statement uniqueness failure: the
 * constraint text is ONLY on `cause`, and `message` never contains "unique".
 */
function drizzleWrappedSlugCollision(slug: string, dataJson = '{}'): Error {
  const cause = new Error(
    'SQLITE_CONSTRAINT: UNIQUE constraint failed: entries.collectionId, entries.slug'
  )
  cause.name = 'LibsqlError'
  const wrapped = new Error(
    `Failed query: insert into "entries" ("id", "collectionId", "slug", "status", "data", "version", "createdAt", "updatedAt", "tenant_id") values (?, ?, ?, ?, ?, ?, ?, ?, ?) returning "id", "slug"\nparams: e9,c1,${slug},draft,${dataJson},1,2026-01-01T00:00:00.000Z,2026-01-01T00:00:00.000Z,t1`
  )
  wrapped.name = 'Error'
  Object.defineProperty(wrapped, 'cause', { value: cause })
  // Guard the premise of D1: the classifier must not be able to see the constraint in `message`.
  expect(/unique/i.test(wrapped.message)).toBe(false)
  return wrapped
}

const COLLECT = {
  id: 'c1',
  tenantId: 't1',
  name: 'Posts',
  slug: 'posts',
  fields: [],
  supportedLocales: ['en'],
  defaultLocale: 'en',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

describe('D1 — Drizzle-wrapped slug collisions must reach the documented DUPLICATE_SLUG branch', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    mockCollectionsRepo.findById.mockResolvedValue(COLLECT as never)
    mockEntriesRepo.findSlugsByPrefix.mockResolvedValue([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('create() returns DUPLICATE_SLUG instead of throwing when the raced insert is wrapped by Drizzle', async () => {
    // Both the first attempt and the retry collide, exactly like a concurrent claim.
    mockEntriesRepo.create.mockRejectedValue(drizzleWrappedSlugCollision('hello'))

    const settled = await (async () => {
      try {
        return { threw: undefined, value: await entriesService.create(db, { collectionId: 'c1', slug: 'hello', data: { title: 'Hello' } }, 'u1', 't1') }
      } catch (err) {
        return { threw: err, value: undefined }
      }
    })()

    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(false)
    if (settled.value && !settled.value.success) expect(settled.value.error.code).toBe('DUPLICATE_SLUG')
  })

  it('duplicate() returns DUPLICATE_SLUG instead of throwing when the raced insert is wrapped by Drizzle', async () => {
    mockEntriesRepo.findById.mockResolvedValue({
      id: 'e1',
      collectionId: 'c1',
      slug: 'hello',
      status: 'draft',
      data: { title: 'Hello' },
      version: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      tenantId: 't1',
    } as never)
    mockEntriesRepo.findSlugsByPrefix.mockResolvedValue([])
    mockEntriesRepo.create.mockRejectedValue(drizzleWrappedSlugCollision('hello-copy'))

    const settled = await (async () => {
      try {
        return { threw: undefined, value: await entriesService.duplicate(db, 'e1', 'u1', 't1') }
      } catch (err) {
        return { threw: err, value: undefined }
      }
    })()

    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(false)
    if (settled.value && !settled.value.success) expect(settled.value.error.code).toBe('DUPLICATE_SLUG')
  })

  it('create() still re-throws a non-uniqueness driver error (classifier is not a catch-all)', async () => {
    const boom = new Error('Failed query: insert into "entries" (...) params: e9,c1,hello\n')
    Object.defineProperty(boom, 'cause', { value: new Error('no such column: tenant_id') })
    mockEntriesRepo.create.mockRejectedValue(boom)

    let threw: unknown
    try {
      await entriesService.create(db, { collectionId: 'c1', slug: 'hello', data: { title: 'Hello' } }, 'u1', 't1')
    } catch (err) {
      threw = err
    }
    expect(threw).toBe(boom)
  })
})

/**
 * D2 — real SQL, real drizzle wrapping, real race.
 *
 * The batch stub mirrors production D1, which cannot make db.batch() atomic
 * (conceded by the code comment at entries.service.ts:938-939): legs run one at a time,
 * so another writer's row can land between the service\'s slug pre-check (:914) and the
 * write. That injects a genuine entries-collection_slug_unique violation whose
 * DrizzleQueryError text also carries the request payload.
 */
const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

async function seed() {
  await db.insert(collections).values({
    id: 'c1', tenantId: TENANT, name: 'Posts', slug: 'posts', fields: [],
    supportedLocales: ['en'], createdAt: NOW, updatedAt: NOW,
  })
  await db.insert(entries).values([
    { id: 'e1', collectionId: 'c1', slug: 'hello', status: 'draft', data: { title: 'seed' }, version: 1, createdAt: NOW, updatedAt: NOW, tenantId: TENANT },
    { id: 'e2', collectionId: 'c1', slug: 'taken', status: 'draft', data: { title: 'other' }, version: 1, createdAt: NOW, updatedAt: NOW, tenantId: TENANT },
  ])
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seed()
})

afterEach(() => {
  harness?.close()
})

/** Batch that lets a competing writer claim `slug` after the pre-check, then runs legs serially. */
function racingBatch(squatterId: string, squatterSlug: string): Database['batch'] {
  return (async (queries: Array<{ execute: () => Promise<unknown> }>) => {
    await db.insert(entries).values({
      id: squatterId, collectionId: 'c1', slug: squatterSlug, status: 'draft',
      data: { title: 'squatter' }, version: 1, createdAt: NOW, updatedAt: NOW, tenantId: TENANT,
    })
    let firstError: unknown
    const results: unknown[] = []
    for (const query of queries) {
      try {
        results.push(await query.execute())
      } catch (err) {
        firstError ??= err
        results.push({ results: [] })
      }
    }
    if (firstError) throw firstError
    return results
  }) as unknown as Database['batch']
}

describe('D2 — uniqueness attribution must name the constraint target, not just a table word', () => {
  it('a slug collision whose wrapped SQL params merely mention "entry_versions" is DUPLICATE_SLUG, not VERSION_CONFLICT', async () => {
    const racingDb = Object.create(db) as Database
    racingDb.batch = racingBatch('e3', 'raced')

    const settled = await (async () => {
      try {
        return { threw: undefined, value: await entriesService.update(
          racingDb, 'e1',
          // payload deliberately names the other table: it lands in Drizzle's "params:" text
          { slug: 'raced', data: { note: 'mirrors the entry_versions table' } },
          'u1', undefined, TENANT
        ) }
      } catch (err) {
        return { threw: err, value: undefined }
      }
    })()

    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(false)
    if (settled.value && !settled.value.success) {
      // Premise guard: the text the classifier really saw does mention entry_versions.
      expect(JSON.stringify(settled.value.error)).not.toMatch(/VERSION_CONFLICT/)
      expect(settled.value.error.code).toBe('DUPLICATE_SLUG')
    }
    // The raced write must not stand.
    const row = await db.select().from(entries).where(eq(entries.id, 'e1')).limit(1)
    expect(row[0]?.slug).toBe('hello')
    expect(row[0]?.version).toBe(1)
  })

  it('a real entry_versions(entryId, version) collision still reports the snapshot conflict even though the wrapped params name entries', async () => {
    // Sequential (no-batch) driver path: the snapshot insert throws for real here, and
    // its DrizzleQueryError text carries the payload mentioning `entries` as well.
    // Pre-claim the version this write produces.
    await db.insert(entryVersions).values({
      id: 'snap-ahead', entryId: 'e1', tenantId: TENANT, version: 2,
      data: { title: 'other-writer' }, createdBy: 'u9', createdAt: NOW,
    })
    const noBatchDb = Object.create(db) as Database
    noBatchDb.batch = undefined as unknown as Database['batch']

    const settled = await (async () => {
      try {
        return { threw: undefined, value: await entriesService.update(
          noBatchDb, 'e1', { data: { note: 'writes the entries row and the entry_versions row' } }, 'u1', 1, TENANT
        ) }
      } catch (err) {
        return { threw: err, value: undefined }
      }
    })()

    expect(settled.threw).toBeUndefined()
    expect(settled.value?.success).toBe(false)
    // Attribution must land on the snapshot side, never on the slug side.
    if (settled.value && !settled.value.success) expect(settled.value.error.code).toBe('VERSION_CONFLICT')
  })
})
