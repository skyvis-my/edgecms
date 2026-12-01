/**
 * ROUND 8 lane λ2 — Defect 1 (High) at the ANONYMOUS HTTP seam.
 *
 * Minimal repro from the ticket: one `many-to-many` field `tags` on a published entry with
 * 150 links. Before this lane
 *
 *   GET /api/public/<col>/<entry>?populate=tags&depth=1
 *
 * returned `entry.data.tags.length === 100` with NO `populateTruncated` in the body and NO
 * `X-EdgeCMS-Populate-Truncated` header, i.e. a client could not distinguish 100 from 100,000.
 * Reachability (unauthenticated, no tenant mount required — `tenantCtx?.tenant.id ?? 'global'`)
 * runs public.controller.ts:372-405 -> public.service.ts:756-772 -> snapshot.service.ts:429/433
 * -> relations.resolver.ts:372 -> relations.repository.ts:160. `snapshot.service.ts` is owned
 * by another lane and was only READ to verify the chain.
 *
 * This file pins the NEW contract, including the asymmetry table the response now has:
 *   rows capped      -> populateTruncated: true   (relation fields present but truncated)
 *   sources dropped  -> populateTruncated: true   (some entries keep their stored ids)
 *   nothing to link  -> key ABSENT, field keeps its stored value
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createMockKV } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { collections, entries, relations } from '@/database/schema'
import { entriesRepository } from '@/entries/entries.repository'
import { relationsRepository } from '@/relations/relations.repository'
import { kvService } from '@/cache/kv.service'
import * as populateBudget from '@/relations/relations.resolver'

const now = '2026-07-01T00:00:00.000Z'
const TENANT = 'global'
const COLLECTION_ID = 'c-public-tags'
const COLLECTION_SLUG = 'tagged'
const SOURCE_ID = 'entry-with-150'
const FIELD = 'tags'
const TOTAL_LINKS = 150
const CAP = 100

let harness: RealD1Harness
let db: Database
let kv: KVNamespace

const mockWorkerEnv: Record<string, unknown> = {}
vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))
vi.mock('@/auth/auth.middleware', () => ({ betterAuthPlugin: new Elysia() }))

const { publicController } = await import(`@/public/public.controller?bypass=${Date.now()}`)
const app = new Elysia().use(publicController)

const { POPULATE_MAX_RELATION_STATEMENTS, runWithPopulateBudget, getActivePopulateBudget } =
  populateBudget
const { relationsResolver } = populateBudget

async function seed(linkCount: number) {
  await db.insert(collections).values({
    id: COLLECTION_ID,
    tenantId: TENANT,
    name: 'Tagged',
    slug: COLLECTION_SLUG,
    singleton: false,
    fields: [
      { name: 'title', type: 'text', required: false, localizable: false },
      { name: FIELD, type: 'relation', required: false, localizable: false },
    ],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: now,
    updatedAt: now,
  })

  const rows: Array<typeof entries.$inferInsert> = [
    {
      id: SOURCE_ID,
      collectionId: COLLECTION_ID,
      slug: SOURCE_ID,
      status: 'published',
      data: { [FIELD]: [] },
      version: 1,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    },
  ]
  const rels: Array<typeof relations.$inferInsert> = []
  for (let i = 0; i < linkCount; i++) {
    const id = `tag-${String(i).padStart(3, '0')}`
    rows.push({
      id,
      collectionId: COLLECTION_ID,
      slug: id,
      status: 'published',
      data: {},
      version: 1,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    })
    rels.push({
      id: `rel-${id}`,
      sourceEntryId: SOURCE_ID,
      targetEntryId: id,
      sourceCollectionId: COLLECTION_ID,
      targetCollectionId: COLLECTION_ID,
      relationType: 'many-to-many',
      fieldName: FIELD,
      sortOrder: 0,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    })
  }
  for (let i = 0; i < rows.length; i += 200) {
    await db.insert(entries).values(rows.slice(i, i + 200))
  }
  for (let i = 0; i < rels.length; i += 200) {
    await db.insert(relations).values(rels.slice(i, i + 200))
  }
}

const pristineFindBySourceEntries = relationsRepository.findBySourceEntries.bind(relationsRepository)
const pristineFindByIds = entriesRepository.findByIds.bind(entriesRepository)

/** Counts statements at the two real seams without changing results. */
function countStatements() {
  const counts = { relationQueries: 0, entryQueries: 0 }
  vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
    async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
      counts.relationQueries += Math.min([...new Set(args[1])].length, 100)
      return pristineFindBySourceEntries(...args)
    }
  )
  vi.spyOn(entriesRepository, 'findByIds').mockImplementation(
    async (...args: Parameters<typeof pristineFindByIds>) => {
      counts.entryQueries += Math.ceil(new Set(args[1]).size / 100)
      return pristineFindByIds(...args)
    }
  )
  return { ...counts, total: () => counts.relationQueries + counts.entryQueries }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  kv = createMockKV()
  mockWorkerEnv.DB = harness.db
  mockWorkerEnv.CACHE = kv
  kvService.__resetInMemorySnapshotCacheForTests()
})

afterEach(() => harness?.close())

describe('R8-λ2 the anonymous row-cap response says so', () => {
  it('reproduces the premise over HTTP: 150 links, 100 come back', async () => {
    await seed(TOTAL_LINKS)
    const response = await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as { entry?: { data?: Record<string, unknown> } }
    expect(body.entry).toBeDefined()
    expect((body.entry?.data?.[FIELD] as unknown[]) ?? []).toHaveLength(CAP)
  })

  it('sets populateTruncated in the BODY when rows (not sources, not statements) were capped', async () => {
    await seed(TOTAL_LINKS)
    const counts = countStatements()

    const response = await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    const body = (await response.json()) as Record<string, unknown>

    console.log(
      `[r8-l2] entry depth=1 over 150 links: statements=${counts.total()} ` +
        `populateTruncated=${JSON.stringify(body.populateTruncated)}`
    )
    // This request is ~1 statement: it cannot be the statement budget reporting.
    expect(counts.total()).toBeLessThan(POPULATE_MAX_RELATION_STATEMENTS)
    // Before this lane: key absent. The client saw 100 and had to guess.
    expect(body.populateTruncated).toBe(true)
    expect(response.headers.get('x-edgecms-populate-truncated')).toBe('depth')
  })

  it('does NOT flag the same route when the entry has fewer links than the cap', async () => {
    await seed(3)
    const response = await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    const body = (await response.json()) as Record<string, unknown>
    const entryData = (body.entry as { data?: Record<string, unknown> } | undefined)?.data
    expect(entryData?.[FIELD] ?? []).toHaveLength(3)
    // Absent, not false: a complete payload keeps its documented shape byte-for-byte.
    expect('populateTruncated' in body).toBe(false)
    expect(response.headers.get('x-edgecms-populate-truncated')).toBeNull()
  })

  it('does NOT flag an entry that has no relations at all (nothing to return != capped)', async () => {
    await seed(0)
    const response = await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect('populateTruncated' in body).toBe(false)
    expect(response.headers.get('x-edgecms-populate-truncated')).toBeNull()
    // The field keeps its stored representation, which is the pre-existing shape.
    const emptyEntryData = (body.entry as { data?: Record<string, unknown> } | undefined)?.data
    expect(emptyEntryData?.[FIELD]).toEqual([])
  })

  it('never persists a row-truncated snapshot: a repeat request re-reads instead of replaying', async () => {
    await seed(TOTAL_LINKS)
    const counts = countStatements()

    const first = await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    const afterFirst = counts.total()
    expect((await first.json()) as unknown).toBeDefined()
    expect(first.headers.get('cache-control')).toContain('no-store')

    const second = await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    const body2 = (await second.json()) as Record<string, unknown>
    // Zero new statements would mean the degraded body was served from KV, which is the
    // failure round 7 closed for the statement budget and this lane closes for the row cap.
    expect(counts.total()).toBeGreaterThan(afterFirst)
    expect(body2.populateTruncated).toBe(true)
    expect(second.headers.get('cache-control')).toContain('no-store')
  })
})

describe('R8-λ2 rows and sources are different channels that share one body flag', () => {
  it('reports the row cap through the budget without dropping a single source', async () => {
    await seed(TOTAL_LINKS)
    const outcome = await runWithPopulateBudget(POPULATE_MAX_RELATION_STATEMENTS, () =>
      relationsResolver.populateMany(
        db,
        [
          {
            id: SOURCE_ID,
            tenantId: TENANT,
            collectionId: COLLECTION_ID,
            slug: SOURCE_ID,
            status: 'published',
            data: {},
            version: 1,
            publishAt: null,
            unpublishAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        [FIELD],
        1,
        1,
        new Set<string>(),
        TENANT
      )
    )
    expect(outcome.sourcesDropped).toBe(0)
    expect(outcome.sourcesAtRowCap).toBe(1)
    expect(outcome.truncated).toBe(true)
  })

  it('has an active budget on the frame for a public generation (no unwrapped seam)', async () => {
    await seed(TOTAL_LINKS)
    let seen: number | undefined
    vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
      async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
        seen = getActivePopulateBudget()?.max
        return pristineFindBySourceEntries(...args)
      }
    )
    await app.handle(
      new Request(
        `http://localhost/api/public/${COLLECTION_SLUG}/${SOURCE_ID}?populate=${FIELD}&depth=1`
      )
    )
    expect(seen).toBe(POPULATE_MAX_RELATION_STATEMENTS)
  })
})
