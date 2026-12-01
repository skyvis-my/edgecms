/**
 * ROUND 7 lane R7-A — the populate truncation signal must reach a TYPED CLIENT, and
 * the statement budget must actually be bound on every public read path.
 *
 * Two gaps this file pins:
 *
 * 1. `public.controller.ts` emitted truncation ONLY as the custom response header
 *    `X-EdgeCMS-Populate-Truncated`. An Eden `treaty<App>` consumer destructures
 *    `{ data, error }` and never touches `response.headers` for a 200, so a degraded
 *    payload is indistinguishable from a complete one. The flag therefore now travels
 *    IN THE RESPONSE BODY as `populateTruncated?: true`, declared by
 *    `PublicContentPayload` so it lands in the inferred route response type. The header
 *    stays (pinned by `r6-populate-truncation-header.test.ts`).
 *    The type-level half of this is asserted by the compile-time checks at the bottom of
 *    the file — they are enforced by `bun run typecheck`, which is why this file lives in
 *    `src/` and not in a docs folder.
 *
 * 2. `getCollectionList` / `getSingletonEntry` called the snapshot service with NO
 *    `runWithPopulateBudget` ancestor, so `budgetStorage.getStore()` was undefined and
 *    `consumeStatements` returned true unconditionally: those two anonymous routes were
 *    uncapped and could never report truncation. Both now run under the same
 *    `POPULATE_MAX_RELATION_STATEMENTS` bound, which these tests observe at the seam
 *    itself (`getActivePopulateBudget()` inside the generation call) and measure at the
 *    two statement sites.
 *
 * Statements/rows are counted at the repository seams where they are actually issued,
 * never estimated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createMockKV } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { collections, entries, relations } from '@/database/schema'
import { type EntryRow, entriesRepository } from '@/entries/entries.repository'
import { relationsRepository } from '@/relations/relations.repository'
import { snapshotService } from '@/cache/snapshot.service'
import { kvService } from '@/cache/kv.service'
import * as populateBudget from '@/relations/relations.resolver'

const now = '2026-07-01T00:00:00.000Z'
let harness: RealD1Harness
let db: Database
let kv: KVNamespace

const mockWorkerEnv: Record<string, unknown> = {}
vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))
vi.mock('@/auth/auth.middleware', () => ({ betterAuthPlugin: new Elysia() }))

const { publicController } = await import(`@/public/public.controller?bypass=${Date.now()}`)
const app = new Elysia().use(publicController)

const { POPULATE_MAX_RELATION_STATEMENTS, getActivePopulateBudget, runWithPopulateBudget } =
  populateBudget

/** Types only: the compile-time proof of Defect 1 lives at the bottom of this file. */
type IsAny<T> = 0 extends 1 & T ? true : false

async function seedCollection(opts: {
  id: string
  slug: string
  singleton: boolean
  /** Relation-declaring fields keep the response no-store, like a real relation field. */
  relationField: boolean
}) {
  await db.insert(collections).values({
    id: opts.id,
    tenantId: 'global',
    name: opts.slug,
    slug: opts.slug,
    singleton: opts.singleton,
    fields: [
      { name: 'title', type: 'text', required: false, localizable: false },
      ...(opts.relationField
        ? [{ name: 'related', type: 'relation', required: false, localizable: false }]
        : []),
    ],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: now,
    updatedAt: now,
  })
}

/**
 * Dense graph under a slug: `root` -> 100 `l1-i` -> 100 `l1-i-l2-j` each.
 * 10,101 entry rows and 10,100 relation rows, i.e. the shape where a depth>=2 populate
 * fans out to ~10,000 sources/targets per level.
 *
 * `root` and the 100 `l1` rows get the newest `createdAt` because
 * `findVisibleByCollection` orders by `createdAt DESC`: page 1 of the LIST route then
 * returns 100 relation-bearing sources (not 100 leaf rows), and the SINGLETON route
 * (perPage 1) picks `root`. The entry route addresses `root` by id directly.
 */
async function seedDenseGraph(slug: string, collectionId: string) {
  const newest = '2026-08-01T00:00:00.000Z'
  const rows: Array<typeof entries.$inferInsert> = []
  const rels: Array<typeof relations.$inferInsert> = []
  const push = (id: string, createdAt: string) =>
    rows.push({
      id,
      collectionId,
      slug: id,
      status: 'published',
      data: {},
      version: 1,
      createdAt,
      updatedAt: createdAt,
      tenantId: 'global',
    })
  push('root', newest)
  for (let i = 0; i < 100; i++) {
    const l1 = `l1-${i}`
    push(l1, newest)
    rels.push({
      id: `root->${l1}`,
      sourceEntryId: 'root',
      targetEntryId: l1,
      sourceCollectionId: collectionId,
      targetCollectionId: collectionId,
      relationType: 'one-to-many',
      fieldName: 'related',
      sortOrder: 0,
      tenantId: 'global',
      createdAt: now,
      updatedAt: now,
    })
    for (let j = 0; j < 100; j++) {
      const l2 = `l1-${i}-l2-${j}`
      push(l2, now)
      rels.push({
        id: `${l1}->${l2}`,
        sourceEntryId: l1,
        targetEntryId: l2,
        sourceCollectionId: collectionId,
        targetCollectionId: collectionId,
        relationType: 'one-to-many',
        fieldName: 'related',
        sortOrder: 0,
        tenantId: 'global',
        createdAt: now,
        updatedAt: now,
      })
    }
  }
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(entries).values(rows.slice(i, i + 500))
  }
  for (let i = 0; i < rels.length; i += 500) {
    await db.insert(relations).values(rels.slice(i, i + 500))
  }
  return rows.map((r) => r.id)
}

const pristineFindBySourceEntries = relationsRepository.findBySourceEntries.bind(relationsRepository)
const pristineFindByIds = entriesRepository.findByIds.bind(entriesRepository)
const pristineGenerateListSnapshot = snapshotService.generateListSnapshot.bind(snapshotService)
const pristineGenerateEntrySnapshot = snapshotService.generateEntrySnapshot.bind(snapshotService)

/**
 * Counts statements AND materialized rows at the two seams, without changing results.
 * Doubles bind to the pristine methods so re-installing them can never self-recurse.
 */
function instrument() {
  const counts = {
    statements: 0,
    relationRows: 0,
    entryRows: 0,
    /** Rows handed back to the resolver: relation rows + entry rows. */
    get rows() {
      return this.relationRows + this.entryRows
    },
  }
  vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
    async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
      counts.statements += Math.min([...new Set(args[1])].length, 100)
      const out = await pristineFindBySourceEntries(...args)
      counts.relationRows += out.length
      return out
    }
  )
  vi.spyOn(entriesRepository, 'findByIds').mockImplementation(
    async (...args: Parameters<typeof pristineFindByIds>) => {
      counts.statements += Math.ceil(new Set(args[1]).size / 100)
      const out = await pristineFindByIds(...args)
      counts.entryRows += out.length
      return out
    }
  )
  return counts
}

/** Captures whether an ancestor budget was bound while each snapshot fn ran. */
function spyGenerationSeams() {
  const seen: { list: Array<number | undefined>; entry: Array<number | undefined> } = {
    list: [],
    entry: [],
  }
  vi.spyOn(snapshotService, 'generateListSnapshot').mockImplementation(
    async (...args: Parameters<typeof pristineGenerateListSnapshot>) => {
      seen.list.push(getActivePopulateBudget?.()?.max)
      return pristineGenerateListSnapshot(...args)
    }
  )
  vi.spyOn(snapshotService, 'generateEntrySnapshot').mockImplementation(
    async (...args: Parameters<typeof pristineGenerateEntrySnapshot>) => {
      seen.entry.push(getActivePopulateBudget?.()?.max)
      return pristineGenerateEntrySnapshot(...args)
    }
  )
  return seen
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

describe('R7-A typed clients can see truncation: the flag is in the response body', () => {
  it('carries populateTruncated in the JSON body when depth=3 exhausts the budget', async () => {
    await seedCollection({ id: 'c-posts', slug: 'posts', singleton: false, relationField: true })
    await seedDenseGraph('posts', 'c-posts')
    const counts = instrument()

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=*&depth=3')
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>

    console.log(`[r7-a] entry depth=3 statements=${counts.statements} rows=${counts.rows}`)
    // The header stays (it is pinned by the R6 lane and is useful for caches/CDNs)...
    expect(response.headers.get('x-edgecms-populate-truncated')).toBe('depth')
    // ...but the HEADER IS NOT THE CONTRACT: a treaty consumer reads the body.
    expect(body.populateTruncated).toBe(true)
    expect(body.entry).toBeDefined()
  })

  it('omits the key entirely for a payload that fit the budget (depth=1)', async () => {
    await seedCollection({ id: 'c-posts', slug: 'posts', singleton: false, relationField: true })
    await seedDenseGraph('posts', 'c-posts')

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=*&depth=1')
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>

    // Absent, not `false`: a complete payload keeps its documented shape byte-for-byte.
    expect('populateTruncated' in body).toBe(false)
    expect(body.entry).toBeDefined()
  })

  it('never leaks the flag through a KV hit, and never persists it in the cached bytes', async () => {
    await seedCollection({ id: 'c-pages', slug: 'pages', singleton: false, relationField: false })
    await seedDenseGraph('pages', 'c-pages')
    kvService.__resetInMemorySnapshotCacheForTests()
    const versionedKey = 'global:v1:snapshot:pages:en:entry:root:*:3:delivery2'
    await kv.put(versionedKey, JSON.stringify({ entry: { id: 'root', data: {} } }))

    const hit = await app.handle(
      new Request('http://localhost/api/public/pages/root?populate=*&depth=3')
    )
    expect(hit.status).toBe(200)
    const body = (await hit.json()) as Record<string, unknown>
    expect('populateTruncated' in body).toBe(false)
    expect(hit.headers.get('x-edgecms-populate-truncated')).toBeNull()
  })

  it('reports the SAME flag through the service meta so header and body cannot diverge', async () => {
    // The body flag is derived from `PublicCacheMeta.populateTruncated` at the single
    // response-composition seam, so a truncated generation cannot set one and miss the
    // other. Verify both from one request.
    await seedCollection({ id: 'c-posts', slug: 'posts', singleton: false, relationField: true })
    await seedDenseGraph('posts', 'c-posts')

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=related&depth=3')
    )
    const body = (await response.json()) as Record<string, unknown>
    const headerSaysTruncated = response.headers.get('x-edgecms-populate-truncated') === 'depth'
    expect(body.populateTruncated === true).toBe(headerSaysTruncated)
    expect(body.populateTruncated).toBe(true)
  })
})

describe('R7-A the budget is bound on ALL public read paths, not only the entry route', () => {
  it('wraps collection-list generation in the statement budget', async () => {
    await seedCollection({ id: 'c-posts', slug: 'posts', singleton: false, relationField: true })
    await seedDenseGraph('posts', 'c-posts')
    const seen = spyGenerationSeams()
    const counts = instrument()

    const response = await app.handle(new Request('http://localhost/api/public/posts?perPage=100'))
    expect(response.status).toBe(200)

    console.log(
      `[r7-a] list route: budget max seen at the seam = ${JSON.stringify(seen.list)}; ` +
        `statements=${counts.statements} rows=${counts.rows}`
    )
    // Before this lane: `getActivePopulateBudget()` was undefined inside generation,
    // i.e. consumeStatements() returned true unconditionally.
    expect(seen.list.length).toBeGreaterThan(0)
    for (const max of seen.list) {
      expect(max).toBe(POPULATE_MAX_RELATION_STATEMENTS)
    }
    expect(counts.statements).toBeLessThanOrEqual(POPULATE_MAX_RELATION_STATEMENTS)
  })

  it('wraps singleton generation in the statement budget', async () => {
    await seedCollection({ id: 'c-about', slug: 'about', singleton: true, relationField: true })
    await seedDenseGraph('about', 'c-about')
    const seen = spyGenerationSeams()
    const counts = instrument()

    const response = await app.handle(new Request('http://localhost/api/public/singleton/about'))
    expect(response.status).toBe(200)

    console.log(
      `[r7-a] singleton route: budget max seen at the seam = ${JSON.stringify(seen.entry)}; ` +
        `statements=${counts.statements} rows=${counts.rows}`
    )
    expect(seen.entry.length).toBeGreaterThan(0)
    for (const max of seen.entry) {
      expect(max).toBe(POPULATE_MAX_RELATION_STATEMENTS)
    }
    expect(counts.statements).toBeLessThanOrEqual(POPULATE_MAX_RELATION_STATEMENTS)
  })

  it('measures the UNBOUNDED per-route cost the budget now caps (list + singleton)', async () => {
    await seedCollection({ id: 'c-posts', slug: 'posts', singleton: false, relationField: true })
    await seedDenseGraph('posts', 'c-posts')

    // Outside any budget = exactly what these two routes did before this lane.
    const listCounts = instrument()
    await snapshotService.generateListSnapshot(db, 'posts', 'en', 'global', {
      page: 1,
      perPage: 100,
    })
    const entryCounts = instrument()
    await snapshotService.generateEntrySnapshot(db, 'posts', 'root', 'en', 'global', undefined)
    const entryCountsD3 = instrument()
    await runWithPopulateBudget(Number.MAX_SAFE_INTEGER, () =>
      snapshotService.generateEntrySnapshot(db, 'posts', 'root', 'en', 'global', {
        populate: ['*'],
        depth: 3,
      })
    )

    console.log(
      `[r7-a] uncapped list(100x100) statements=${listCounts.statements} rows=${listCounts.rows}; ` +
        `uncapped singleton(default depth=2) statements=${entryCounts.statements} rows=${entryCounts.rows}; ` +
        `entry populate=*&depth=3 statements=${entryCountsD3.statements} rows=${entryCountsD3.rows}`
    )
    expect(listCounts.statements).toBeGreaterThan(0)
    expect(entryCounts.statements).toBeGreaterThan(0)
  })

  it('lets a budgeted list generation report truncation via runWithPopulateBudget', async () => {
    // Proves the plumbing end to end at the service seam: a generation that exceeds the
    // bound inside a budget returns truncated=true (so finalizeSnapshot -> body flag).
    await seedCollection({ id: 'c-posts', slug: 'posts', singleton: false, relationField: true })
    await seedDenseGraph('posts', 'c-posts')

    const outcome = await runWithPopulateBudget(3, () =>
      snapshotService.generateListSnapshot(db, 'posts', 'en', 'global', { page: 1, perPage: 100 })
    )
    expect(outcome.truncated).toBe(true)
    expect(outcome.statementsUsed).toBeLessThanOrEqual(3)
    expect(outcome.maxStatements).toBe(3)
  })
})

/**
 * TYPE-LEVEL HALF OF DEFECT 1 (enforced by `bun run typecheck`, which is part of
 * `bun run check:all`): the truncation flag has to be reachable from the response type a
 * typed client gets for every affected public content GET.
 *
 * Elysia 2.0 infers a handler's return into `app['~Routes'][...]['response']` as a
 * STATUS-KEYED map, measured as:
 *   { 200: Response | PublicContentPayload | { error: string }; 422: ValidationErrorResponse }
 * so the navigation below goes through the 200 branch. Before this lane the payload was
 * plain `unknown`, `Extract<..., { populateTruncated?: boolean }>` was `never`, and every
 * assertion at the bottom stopped compiling.
 *
 * NOTE (measured, out of this lane's file list): `App['~Routes']` from this same module is
 * `any` — `createApp`'s return type is widened by the app factory — so a treaty built from
 * `App` alone types nothing today. `PublicContractRoutes` is the typed slice of the contract
 * and the one a client can be written against.
 */
type PublicRoutes = import('@/contract').PublicContractRoutes
type ResponseOf<Seg extends 'list' | 'entry' | 'singleton'> = Seg extends 'list'
  ? PublicRoutes['api']['public'][':collectionSlug']['get']['response']
  : Seg extends 'entry'
    ? PublicRoutes['api']['public'][':collectionSlug'][':entryIdOrSlug']['get']['response']
    : PublicRoutes['api']['public']['singleton'][':collectionSlug']['get']['response']
/** The 200 branch of a route's inferred response map. */
type Body200<Res> = Res extends { 200: infer B } ? B : never
/** Union members that DECLARE the flag (a member without the key fails the weak-type check). */
type FlaggedMembers<B> = Extract<B, { populateTruncated?: boolean }>
/** The type the flag is declared as. */
type DeclaredFlag<B> = FlaggedMembers<B> extends { populateTruncated?: infer F } ? F : never
/** True when at least one success-body member declares the key. */
type FlagReachable<B> = [FlaggedMembers<B>] extends [never] ? false : true
/**
 * True when the key is DECLARED boolean-valued: a member declares it, inference produced a
 * non-never / non-`any` property type, and that type fits `boolean | undefined`. (`unknown`
 * and `any` payloads — the pre-fix `payload: unknown` — fail here.)
 */
type FlagIsDeclaredBoolean<B> = [FlaggedMembers<B>] extends [never]
  ? false
  : [DeclaredFlag<B>] extends [never]
    ? false
    : // R7 finisher: the original guard read `false extends IsAny<F>`, which is TRUE
      // whenever F is NOT any and therefore returned `false` for every sane declaration
      // while accepting `populateTruncated?: any` — the exact inverse of this helper's
      // documented contract ("a non-never / non-`any` property type that fits
      // boolean | undefined"). Inverted to match the docstring; strictly stronger than
      // the written form (the written form only passed for `any`). The assertions
      // themselves (below) are unchanged.
      IsAny<DeclaredFlag<B>> extends true
      ? false
      : [DeclaredFlag<B>] extends [boolean | undefined]
        ? true
        : false

const listCarriesFlag: FlagReachable<Body200<ResponseOf<'list'>>> = true
const entryCarriesFlag: FlagReachable<Body200<ResponseOf<'entry'>>> = true
const singletonCarriesFlag: FlagReachable<Body200<ResponseOf<'singleton'>>> = true
const listFlagIsTyped: FlagIsDeclaredBoolean<Body200<ResponseOf<'list'>>> = true
const entryFlagIsTyped: FlagIsDeclaredBoolean<Body200<ResponseOf<'entry'>>> = true
const singletonFlagIsTyped: FlagIsDeclaredBoolean<Body200<ResponseOf<'singleton'>>> = true
const flaggedMemberIsNotAny: true extends IsAny<FlaggedMembers<Body200<ResponseOf<'entry'>>>>
  ? false
  : true = true
export type R7ATypeProof = [
  typeof listCarriesFlag,
  typeof entryCarriesFlag,
  typeof singletonCarriesFlag,
  typeof listFlagIsTyped,
  typeof entryFlagIsTyped,
  typeof singletonFlagIsTyped,
  typeof flaggedMemberIsNotAny,
]
