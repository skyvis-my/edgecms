/**
 * ROUND 6 lane R6-U — truncation must travel from the resolver budget to the client.
 *
 * Path: `runWithPopulateBudget` (relations.resolver) reports `truncated` ->
 * `getCollectionEntry` passes it into `finalizeSnapshot` as `populateTruncated` ->
 * it lands on `PublicCacheMeta.populateTruncated` -> the controller's
 * `setPublicCacheHeaders` emits `X-EdgeCMS-Populate-Truncated`. The flag is an explicit
 * return field threaded through the call stack — no global/singleton — and a KV HIT
 * never carries it, because a hit skips generation entirely.
 *
 * The header cases run the REAL chain end-to-end against the real-SQL D1 harness:
 * publicController -> publicService.getCollectionEntry -> snapshotService ->
 * relationsResolver under POPULATE_MAX_RELATION_STATEMENTS, with statement-site spies
 * that count without changing results. A dense fixture (root -> 100 targets -> each
 * target -> 100 more) needs ~402 statements unbounded, so depth=3 truncates and
 * depth=1 does not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createMockKV } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { collections, entries, relations } from '@/database/schema'
import { type EntryRow, entriesRepository } from '@/entries/entries.repository'
import { relationsRepository } from '@/relations/relations.repository'
import { kvService } from '@/cache/kv.service'

const now = '2026-07-01T00:00:00.000Z'
let harness: RealD1Harness
let db: Database
let kv: KVNamespace

const mockWorkerEnv: Record<string, unknown> = {}
vi.mock('cloudflare:workers', () => ({ env: mockWorkerEnv }))
vi.mock('@/auth/auth.middleware', () => ({ betterAuthPlugin: new Elysia() }))

const { publicController } = await import(`@/public/public.controller?bypass=${Date.now()}`)
const { POPULATE_MAX_RELATION_STATEMENTS } = await import(
  `@/relations/relations.resolver?bypass=${Date.now()}`
)
const app = new Elysia().use(publicController)

async function seedDenseGraph(levels: number) {
  await db.insert(collections).values({
    id: 'c-posts',
    tenantId: 'global',
    name: 'Posts',
    slug: 'posts',
    singleton: false,
    fields: [
      { name: 'title', type: 'text', required: false, localizable: false },
      { name: 'related', type: 'relation', required: false, localizable: false },
    ],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: now,
    updatedAt: now,
  })

  const rows: Array<typeof entries.$inferInsert> = []
  const rels: Array<typeof relations.$inferInsert> = []
  // Globally unique ids/slugs: each child id is `<parent>-l<level>-<index>`, so a
  // root with two levels yields root, root-l1-0..99, root-l1-0-l0-0..99 (10,101 rows).
  const addLevel = (ids: string[], level: number, remaining: number) => {
    if (remaining === 0) return
    for (const id of ids) {
      const children = Array.from({ length: 100 }, (_, j) => `${id}-l${level}-${j}`)
      for (const childId of children) {
        rows.push({
          id: childId,
          collectionId: 'c-posts',
          slug: childId,
          status: 'published',
          data: {},
          version: 1,
          createdAt: now,
          updatedAt: now,
          tenantId: 'global',
        })
        rels.push({
          id: `${id}->${childId}`,
          sourceEntryId: id,
          targetEntryId: childId,
          sourceCollectionId: 'c-posts',
          targetCollectionId: 'c-posts',
          relationType: 'one-to-many',
          fieldName: 'related',
          sortOrder: 0,
          tenantId: 'global',
          createdAt: now,
          updatedAt: now,
        })
      }
      addLevel(children, level + 1, remaining - 1)
    }
  }

  rows.push({
    id: 'root',
    collectionId: 'c-posts',
    slug: 'root',
    status: 'published',
    data: {},
    version: 1,
    createdAt: now,
    updatedAt: now,
    tenantId: 'global',
  })
  addLevel(['root'], 1, levels)

  // Chunk inserts to stay well inside D1 statement size limits.
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(entries).values(rows.slice(i, i + 500))
  }
  for (let i = 0; i < rels.length; i += 500) {
    await db.insert(relations).values(rels.slice(i, i + 500))
  }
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

/**
 * Statement-site spies that count without changing results. They BIND to the pristine
 * repository methods captured at module load, so a later `vi.restoreAllMocks()` can
 * never make the spy re-invoke itself (that recursion is what blew the stack when the
 * first test's spies were restored and then installed again over the spied originals).
 */
const pristineFindBySourceEntries = relationsRepository.findBySourceEntries.bind(relationsRepository)
const pristineFindByIds = entriesRepository.findByIds.bind(entriesRepository)

function countStatements() {
  let relationQueries = 0
  let entryQueries = 0
  const tenantScopes: Array<string | undefined> = []
  vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
    async (...args: Parameters<typeof pristineFindBySourceEntries>) => {
      relationQueries += Math.min([...new Set(args[1])].length, 100)
      tenantScopes.push(args[3])
      return pristineFindBySourceEntries(...args)
    }
  )
  vi.spyOn(entriesRepository, 'findByIds').mockImplementation(
    async (...args: Parameters<typeof pristineFindByIds>) => {
      entryQueries += Math.ceil(new Set(args[1]).size / 100)
      tenantScopes.push(args[2])
      return pristineFindByIds(...args)
    }
  )
  return {
    total: () => relationQueries + entryQueries,
    scopes: () => tenantScopes,
  }
}

describe('R6-U anonymous entry route: budget truncation is observable', () => {
  it('bounds the dense depth=3 wildcard populate well under the ~402-statement worst case', async () => {
    await seedDenseGraph(2)
    const counter = countStatements()

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=*&depth=3')
    )

    expect(response.status).toBe(200)
    console.log(`[r6-e-u] e2e depth=3 statements = ${counter.total()}`)
    // Pre-change this request issued ~402 relation/entry statements (the audit figure;
    // the resolver-level test pins the exact number). With the budget it stops at the
    // last whole level that fits — here 202 — so the assertion fails before the change.
    expect(counter.total()).toBeLessThanOrEqual(POPULATE_MAX_RELATION_STATEMENTS)
    expect(counter.total()).toBeLessThan(402)
  })

  it('emits X-EdgeCMS-Populate-Truncated when depth=3 exhausts the budget', async () => {
    await seedDenseGraph(2)
    const counter = countStatements()

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=*&depth=3')
    )

    expect(response.status).toBe(200)
    expect(counter.total()).toBeLessThanOrEqual(POPULATE_MAX_RELATION_STATEMENTS)
    expect(response.headers.get('x-edgecms-populate-truncated')).toBe('depth')
    // Truncation never makes the response cacheable.
    expect(response.headers.get('cache-control')).toContain('no-store')
    // Tenant predicate survived every query the budget allowed.
    for (const scope of counter.scopes()) {
      expect(scope).toBe('global')
    }
  })

  it('does NOT emit the header for depth=1 on the same graph', async () => {
    await seedDenseGraph(2)
    const counter = countStatements()

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=*&depth=1')
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('x-edgecms-populate-truncated')).toBeNull()
    // depth 1: 1 relation statement for one source + 1 batch fetch.
    expect(counter.total()).toBeLessThanOrEqual(2)

    const body = (await response.json()) as {
      entry: { data: { related?: Array<{ id: string; data?: Record<string, unknown> }> } }
    }
    // Full depth-1 payload preserved: 100 resolved targets, plain rows underneath.
    expect(body.entry.data.related).toHaveLength(100)
    expect(body.entry.data.related?.[0]?.id).toMatch(/^root-l1-\d+$/)
  })

  it('keeps the documented response shape when truncated (arrays/nulls, no partial objects)', async () => {
    await seedDenseGraph(2)

    const response = await app.handle(
      new Request('http://localhost/api/public/posts/root?populate=related&depth=3')
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      entry: { id: string; slug: string; data: Record<string, unknown> }
    }

    expect(body.entry.id).toBe('root')
    const related = body.entry.data.related as Array<Record<string, unknown>>
    expect(Array.isArray(related)).toBe(true)
    for (const target of related.slice(0, 10)) {
      expect(typeof target.id).toBe('string')
      expect(typeof target.slug).toBe('string')
      expect(target.data).toBeDefined()
      // Degraded targets are plain rows: their relation field keeps its stored value,
      // never a half-built populated object.
      const nested = (target.data as Record<string, unknown>).related
      expect(nested === undefined || Array.isArray(nested) || nested === null).toBe(true)
    }
  })

  it('never flags a KV hit even for a deep wildcard populate', async () => {
    // A cacheable collection (no relation FIELDS) still resolves hasRelationTargets
    // through the budgeted recursion, so truncation can occur and then the snapshot —
    // including its truncated shape — is written to KV. The HIT path must not re-derive
    // or re-report truncation: no generation ran.
    await db.insert(collections).values({
      id: 'c-pages',
      tenantId: 'global',
      name: 'Pages',
      slug: 'pages',
      singleton: false,
      fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
      defaultLocale: 'en',
      supportedLocales: ['en'],
      createdAt: now,
      updatedAt: now,
    })

    const rows: Array<typeof entries.$inferInsert> = []
    const rels: Array<typeof relations.$inferInsert> = []
    const addLevel = (ids: string[], level: number, remaining: number) => {
      if (remaining === 0) return
      for (const id of ids) {
        const children = Array.from({ length: 100 }, (_, j) => `${id}-l${level}-${j}`)
        for (const childId of children) {
          rows.push({
            id: childId,
            collectionId: 'c-pages',
            slug: childId,
            status: 'published',
            data: {},
            version: 1,
            createdAt: now,
            updatedAt: now,
            tenantId: 'global',
          })
          rels.push({
            id: `${id}->${childId}`,
            sourceEntryId: id,
            targetEntryId: childId,
            sourceCollectionId: 'c-pages',
            targetCollectionId: 'c-pages',
            relationType: 'one-to-many',
            fieldName: 'related',
            sortOrder: 0,
            tenantId: 'global',
            createdAt: now,
            updatedAt: now,
          })
        }
        addLevel(children, level + 1, remaining - 1)
      }
    }
    rows.push({
      id: 'root',
      collectionId: 'c-pages',
      slug: 'root',
      status: 'published',
      data: {},
      version: 1,
      createdAt: now,
      updatedAt: now,
      tenantId: 'global',
    })
    addLevel(['root'], 1, 2)
    for (let i = 0; i < rows.length; i += 500) {
      await db.insert(entries).values(rows.slice(i, i + 500))
    }
    for (let i = 0; i < rels.length; i += 500) {
      await db.insert(relations).values(rels.slice(i, i + 500))
    }

    const first = await app.handle(
      new Request('http://localhost/api/public/pages/root?populate=*&depth=3')
    )
    expect(first.status).toBe(200)
    // Relation TARGETS were resolved, so this stays no-store by the existing rule —
    // which also means nothing was cached. Force the KV-hit shape directly instead:
    // seed a stored snapshot and confirm the hit path carries no truncation signal.
    kvService.__resetInMemorySnapshotCacheForTests()
    const versionedKey = `global:v1:snapshot:pages:en:entry:root:*:3:delivery2`
    await kv.put(versionedKey, JSON.stringify({ entry: { id: 'root', data: {} } }))

    const hit = await app.handle(
      new Request('http://localhost/api/public/pages/root?populate=*&depth=3')
    )
    expect(hit.status).toBe(200)
    expect(hit.headers.get('x-edgecms-populate-truncated')).toBeNull()
  })
})
