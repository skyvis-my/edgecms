/**
 * ROUND 8 lane λ2 — Defects 2 and 3 on the ADMIN/authenticated populate surface.
 *
 * Defect 2 (Medium): `entries.service.findByIdWithLocaleAndPopulate` and
 * `findAllWithLocaleAndPopulate` called the resolver with NO budget ancestor.
 * `runWithPopulateBudget` had exactly three call sites, all in `public.service.ts`, and
 * `consumeStatements` returns `true` unconditionally when `budgetStorage.getStore()` is empty,
 * so an authenticated tenant editor could ask for up to 100 sources x depth 3 (~600 D1
 * statements / ~30,000 materialized rows, measured in `relations/r6-populate-statement-budget.test.ts`)
 * and receive a capped payload with zero truncation reporting — the resolver only reports
 * inside a budget.
 *
 * Defect 3 (Medium): `parsePopulateQuery` kept `'*'` as a LITERAL field name. It became
 * `inArray(relations.fieldName, ['*'])`, matched no row, and `populateMany` returned the
 * entries unpopulated with no flag. The `'*' -> resolve everything` translation existed in
 * exactly one place, `cache/snapshot.service.ts:428`, and the public LIST path only worked by
 * accident because it passes `[]`. So `?populate=*` worked publicly and silently returned
 * nothing for admin.
 *
 * Tests are against real SQL so the `populate=*` proof is about rows, not about mocks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { collections, entries, relations } from '@/database/schema'
import type { EntryRow } from '@/entries/entries.repository'
import { entriesService } from '@/entries/entries.service'
import { toServiceResponse } from '@/shared/utils/service-response'
import { relationsRepository } from '@/relations/relations.repository'
import * as resolverModule from '@/relations/relations.resolver'

const now = '2026-07-01T00:00:00.000Z'
const TENANT = 'tenant-admin'
const COLLECTION_ID = 'col-admin'
const TARGET_COLLECTION_ID = 'col-admin-targets'
const CAP = 100

let harness: RealD1Harness
let db: Database

const {
  relationsResolver,
  ADMIN_POPULATE_MAX_RELATION_STATEMENTS,
  ADMIN_POPULATE_MAX_RELATION_ROWS,
  POPULATE_MAX_RELATION_STATEMENTS,
  getActivePopulateBudget,
} = resolverModule

const pristineFindBySourceEntries = relationsRepository.findBySourceEntries.bind(relationsRepository)

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

async function seedCollection() {
  await db.insert(collections).values([
    {
      id: COLLECTION_ID,
      tenantId: TENANT,
      name: 'Posts',
      slug: 'posts',
      singleton: false,
      fields: [
        { name: 'title', type: 'text', required: false, localizable: false },
        { name: 'tags', type: 'relation', required: false, localizable: false },
        { name: 'author', type: 'relation', required: false, localizable: false },
      ],
      defaultLocale: 'en',
      supportedLocales: ['en'],
      createdAt: now,
      updatedAt: now,
    },
    {
      // Targets live in their own collection so a list query over POSTS returns only
      // posts; otherwise the assertion "the page is 2 entries" measures the fixture.
      id: TARGET_COLLECTION_ID,
      tenantId: TENANT,
      name: 'Targets',
      slug: 'targets',
      singleton: false,
      fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
      defaultLocale: 'en',
      supportedLocales: ['en'],
      createdAt: now,
      updatedAt: now,
    },
  ])
}

function entryInsert(id: string, data: Record<string, unknown> = {}) {
  return {
    id,
    collectionId: COLLECTION_ID,
    slug: id,
    status: 'published' as const,
    data,
    version: 1,
    tenantId: TENANT,
    createdAt: now,
    updatedAt: now,
  }
}

function targetInsert(id: string) {
  return { ...entryInsert(id), collectionId: TARGET_COLLECTION_ID }
}

/** `posts` sources, each with `links` tags (all sortOrder 0) and one author. */
async function seedGraph(postCount: number, linksPerPost: number) {
  const tagIds = Array.from(
    { length: postCount * linksPerPost },
    (_, i) => `tag-${String(i).padStart(4, '0')}`
  )
  const authorIds = Array.from({ length: postCount }, (_, i) => `author-${i}`)
  const postIds = Array.from({ length: postCount }, (_, i) => `post-${i}`)

  await db.insert(entries).values([
    ...postIds.map((id) => entryInsert(id, { title: id })),
    ...tagIds.map((id) => targetInsert(id)),
    ...authorIds.map((id) => targetInsert(id)),
  ])

  const rels: Array<typeof relations.$inferInsert> = []
  postIds.forEach((postId, p) => {
    for (let j = 0; j < linksPerPost; j++) {
      rels.push({
        id: `${postId}->${tagIds[p * linksPerPost + j]}`,
        sourceEntryId: postId,
        targetEntryId: tagIds[p * linksPerPost + j]!,
        sourceCollectionId: COLLECTION_ID,
        targetCollectionId: TARGET_COLLECTION_ID,
        relationType: 'many-to-many',
        fieldName: 'tags',
        sortOrder: 0,
        tenantId: TENANT,
        createdAt: now,
        updatedAt: now,
      })
    }
    rels.push({
      id: `${postId}->author`,
      sourceEntryId: postId,
      targetEntryId: authorIds[p]!,
      sourceCollectionId: COLLECTION_ID,
      targetCollectionId: TARGET_COLLECTION_ID,
      relationType: 'one-to-one',
      fieldName: 'author',
      sortOrder: 0,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    })
  })
  for (let i = 0; i < rels.length; i += 200) {
    await db.insert(relations).values(rels.slice(i, i + 200))
  }
  return { postIds, tagIds, authorIds }
}

describe('R8-λ2 D3: populate=* resolves everything on the admin surface too', () => {
  beforeEach(async () => {
    await seedCollection()
    await seedGraph(2, 3)
  })

  it('reproduces the premise: the literal "*" matched no relation row', async () => {
    // Direct proof at the repository seam, independent of any parser fix.
    const rows = await relationsRepository.findBySourceEntries(
      db,
      ['post-0'],
      ['*'],
      TENANT
    )
    expect(rows).toEqual([])
  })

  it('returns related entries for the detail route', async () => {
    const result = await entriesService.findByIdWithLocaleAndPopulate(
      db,
      'post-0',
      { populate: '*', depth: '1' },
      TENANT
    )
    expect(result.success).toBe(true)
    if (!result.success) return
    const data = result.data.data as Record<string, unknown>
    expect(Array.isArray(data.tags)).toBe(true)
    expect((data.tags as EntryRow[])).toHaveLength(3)
    expect(data.author).toBeDefined()
    expect(data.author).not.toBeNull()
    // A complete payload carries no truncation keys at all.
    expect('populateTruncated' in result).toBe(false)
  })

  it('returns related entries for the list route', async () => {
    const result = await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: '*', depth: '1', perPage: 100 },
      TENANT
    )
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.entries).toHaveLength(2)
    for (const entry of result.data.entries) {
      expect((entry.data as Record<string, unknown>).tags).toBeDefined()
      expect((entry.data.tags as EntryRow[]).length).toBe(3)
      expect((entry.data.author as EntryRow | null)?.id).toMatch(/^author-/)
    }
  })

  it('treats populate=tags,* as the wildcard, with one relation read per source (no duplicate work)', async () => {
    const captured: Array<{ ids: string[]; fieldNames?: string[] }> = []
    vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
      async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
        captured.push({ ids: [...new Set(args[1])], fieldNames: args[2] })
        return pristineFindBySourceEntries(...args)
      }
    )

    const wildcard = await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: '*', depth: '1', perPage: 100 },
      TENANT
    )
    const combined = await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: 'tags,*', depth: '1', perPage: 100 },
      TENANT
    )

    expect(wildcard.success && combined.success).toBe(true)
    if (!wildcard.success || !combined.success) return
    // Same payload: `*` subsumes the co-listed name rather than doing the work twice.
    expect(combined.data.entries).toEqual(wildcard.data.entries)
    expect(captured).toHaveLength(2)
    for (const call of captured) {
      // fieldNames === undefined is the resolver's "all fields" form.
      expect(call.fieldNames).toBeUndefined()
      expect(call.ids).toHaveLength(2)
    }
  })

  it('keeps a named populate narrowed (the wildcard does not leak into other requests)', async () => {
    const result = await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: 'tags', depth: '1', perPage: 100 },
      TENANT
    )
    expect(result.success).toBe(true)
    if (!result.success) return
    for (const entry of result.data.entries) {
      expect((entry.data as Record<string, unknown>).tags).toBeDefined()
      // `author` was never requested, so it keeps its stored (absent) representation.
      expect((entry.data as Record<string, unknown>).author).toBeUndefined()
    }
  })

  it('treats an all-empty populate list as no populate at all', async () => {
    for (const populate of ['', ',,,', '   ']) {
      const result = await entriesService.findByIdWithLocaleAndPopulate(
        db,
        'post-0',
        { populate, depth: '1' },
        TENANT
      )
      expect(result.success).toBe(true)
      if (!result.success) return
      expect((result.data.data as Record<string, unknown>).tags).toBeUndefined()
      expect('populateTruncated' in result).toBe(false)
    }
  })
})

describe('R8-λ2 D2: admin populate runs inside a budget and reports truncation', () => {
  it('has an ADMIN budget bound on the frame for the detail route', async () => {
    await seedCollection()
    await seedGraph(1, 2)
    const seen: Array<number | undefined> = []
    vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
      async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
        seen.push(getActivePopulateBudget()?.max)
        return pristineFindBySourceEntries(...args)
      }
    )
    await entriesService.findByIdWithLocaleAndPopulate(
      db,
      'post-0',
      { populate: 'tags', depth: '1' },
      TENANT
    )
    // Before this lane this array was [undefined]: no ancestor, so no reporting either.
    // The exported ceiling must be a REAL number first, otherwise `toEqual([undefined])`
    // would pass vacuously against an un-budgeted frame.
    expect(Number.isFinite(ADMIN_POPULATE_MAX_RELATION_STATEMENTS)).toBe(true)
    expect(seen).toEqual([ADMIN_POPULATE_MAX_RELATION_STATEMENTS])
  })

  it('has an ADMIN budget bound on the frame for the list route', async () => {
    await seedCollection()
    await seedGraph(2, 2)
    const seen: Array<number | undefined> = []
    vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
      async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
        seen.push(getActivePopulateBudget()?.max)
        return pristineFindBySourceEntries(...args)
      }
    )
    await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: 'tags', depth: '1', perPage: 100 },
      TENANT
    )
    expect(seen.length).toBeGreaterThan(0)
    expect(Number.isFinite(ADMIN_POPULATE_MAX_RELATION_STATEMENTS)).toBe(true)
    for (const max of seen) {
      expect(max).toBe(ADMIN_POPULATE_MAX_RELATION_STATEMENTS)
    }
  })

  it('reports the row cap on the admin detail envelope instead of silently capping', async () => {
    await seedCollection()
    await seedGraph(1, CAP + 50)
    const result = await entriesService.findByIdWithLocaleAndPopulate(
      db,
      'post-0',
      { populate: 'tags', depth: '1' },
      TENANT
    )
    expect(result.success).toBe(true)
    if (!result.success) return
    // Still capped at the same 100 rows the anonymous route gets...
    expect((result.data.data as Record<string, unknown>).tags).toHaveLength(CAP)
    // ...but the envelope now says so, and says WHICH cap.
    expect(result.populateTruncated).toBe(true)
    expect(result.populateTruncation).toMatchObject({
      reason: 'row_cap',
      sourcesAtRowCap: 1,
      sourcesDropped: 0,
      rowsExhausted: false,
      statementsExhausted: false,
      maxStatements: ADMIN_POPULATE_MAX_RELATION_STATEMENTS,
    })
    expect(result.populateTruncation!.statementsUsed).toBeGreaterThan(0)
  })

  it('reports the row cap on the admin list envelope too', async () => {
    await seedCollection()
    await seedGraph(2, CAP + 50)
    const result = await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: 'tags', depth: '1', perPage: 100 },
      TENANT
    )
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.populateTruncated).toBe(true)
    expect(result.populateTruncation?.sourcesAtRowCap).toBe(2)
    expect(result.populateTruncation?.reason).toBe('row_cap')
  })

  it('gives admin more headroom than the anonymous public read, on purpose', () => {
    expect(ADMIN_POPULATE_MAX_RELATION_STATEMENTS).toBeGreaterThan(
      POPULATE_MAX_RELATION_STATEMENTS
    )
    expect(ADMIN_POPULATE_MAX_RELATION_ROWS).toBeGreaterThan(
      POPULATE_MAX_RELATION_STATEMENTS * CAP
    )
  })

  it('leaves a request that fits byte-identical to the unwrapped pre-fix behaviour', async () => {
    await seedCollection()
    await seedGraph(3, 5)

    // The pre-fix code path, reconstructed literally: resolver called with NO budget ancestor.
    const base = await entriesService.findAllWithLocale(db, { collectionId: COLLECTION_ID }, TENANT)
    expect(base.success).toBe(true)
    if (!base.success) return
    expect(getActivePopulateBudget()).toBeUndefined()
    const before = await relationsResolver.populateMany(
      db,
      base.data.entries,
      ['tags'],
      1,
      1,
      new Set<string>(),
      TENANT
    )

    // Same request through the wrapped service, with the budget observed at the seam.
    let budgetMaxSeen: number | undefined
    vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
      async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
        budgetMaxSeen = getActivePopulateBudget()?.max
        return pristineFindBySourceEntries(...args)
      }
    )
    const after = await entriesService.findAllWithLocaleAndPopulate(
      db,
      { collectionId: COLLECTION_ID, populate: 'tags', depth: '1', perPage: 100 },
      TENANT
    )
    expect(after.success).toBe(true)
    if (!after.success) return
    // The common admin screen is unchanged: same entries, same resolved relation payloads.
    expect(after.data.entries).toEqual(before)
    // No truncation keys appear, so the JSON body is byte-identical for the common case.
    expect('populateTruncated' in after).toBe(false)
    expect('populateTruncation' in after).toBe(false)
    // And it genuinely ran inside a budget while producing that identical payload.
    expect(Number.isFinite(ADMIN_POPULATE_MAX_RELATION_STATEMENTS)).toBe(true)
    expect(budgetMaxSeen).toBe(ADMIN_POPULATE_MAX_RELATION_STATEMENTS)
  })

  /**
   * The service is only half the contract: the flags have to survive the controller.
   * `GET /api/entries/:entryId` returns `toServiceResponse(set, result, ...)` and that
   * helper returns its argument VERBATIM (src/shared/utils/service-response.ts:26-51), and
   * the route declares no `response` validator, so Elysia serializes the extra keys —
   * proven here rather than asserted from reading.
   *
   * `GET /api/entries` (list) is the documented residual: `entries.controller.ts:94-103`
   * hand-builds `{ success, data: result.data.entries, meta }`, so the flags are dropped
   * before the body. That one-line controller change is outside this lane's file list.
   */
  it('survives toServiceResponse so the admin detail HTTP body carries the flags', async () => {
    await seedCollection()
    await seedGraph(1, CAP + 50)
    const result = await entriesService.findByIdWithLocaleAndPopulate(
      db,
      'post-0',
      { populate: 'tags', depth: '1' },
      TENANT
    )
    expect(result.success).toBe(true)
    if (!result.success) return

    const set: { status?: number | string | unknown } = {}
    const body = toServiceResponse(set, result, {
      errorStatusMap: { NOT_FOUND: 200 },
      defaultErrorStatus: 200,
    }) as unknown as Record<string, unknown>

    // No status rewrite: a truncated-but-successful read is still a 200.
    expect(set.status).toBeUndefined()
    expect(body.populateTruncated).toBe(true)
    expect((body.populateTruncation as Record<string, unknown>).reason).toBe('row_cap')
    // JSON.stringify keeps them too — that IS the wire format.
    const wire = JSON.parse(JSON.stringify(body)) as Record<string, unknown>
    expect(wire.populateTruncated).toBe(true)
  })
})
