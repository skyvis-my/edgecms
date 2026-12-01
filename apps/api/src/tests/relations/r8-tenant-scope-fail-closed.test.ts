/**
 * ROUND 8 lane λ2 — Defect 4 (Medium, defense-in-depth): five fail-open tenant predicates.
 *
 * `relations.repository` used `if (tenantId) conditions.push(eq(relations.tenantId, tenantId))`
 * on `findBySourceEntry`, `findBySourceEntries`, `findByTargetEntry`, `findBySourceEntryAndField`
 * and `countBySourceEntryAndField`. Falsy scope meant the predicate was OMITTED and the query
 * spanned ALL TENANTS — the inverse of `requireTenantScope`, the helper the same file already
 * used for its two DELETE methods, and the inverse of `entries.repository` /
 * `collections.repository` (whose local `resolveTenantScope` behaves identically; this module
 * already depended on `requireTenantScope`, so no third convention is introduced here).
 *
 * HONESTY NOTE, stated up front because the program has already been burned by conflating the
 * two: fleet R1/R2 proved NONE of the five was reachable as a live cross-tenant read.
 * `findBySourceEntry` is only reached through `relations.controller.ts:79-87`, which answers
 * 400 TENANT_REQUIRED before the service call (tenant context comes only from the
 * `/api/tenants/:tenantSlug` mount, never from a header); `findByTargetEntry` and
 * `findBySourceEntryAndField` have no production caller at all. This is a LATENT CLASS fix,
 * not an active leak, and these tests are the coverage the fleet identified as missing.
 *
 * Every pre-existing test in `tests/relations/` asserted only one direction ("scopes when
 * tenantId is given"). Nothing pinned the falsy case, so a future caller that forgets the
 * guard would have read the fleet silently AND passed the suite.
 */
import { describe, expect, it } from 'bun:test'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import type { Database } from '@/database/db'
import { relations } from '@/database/schema/relations.schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb } from '@/database/db'
import { collections, entries } from '@/database/schema'

const { relationsRepository } = await import(
  `../../relations/relations.repository?bypass=${Date.now()}`
)

type Captured = Array<{ sql: string; params: unknown[] }>

function makeCaptureDb(rows: unknown[][] = []) {
  const captured: Captured = []
  const db = drizzle(async (sql, params) => {
    captured.push({ sql: String(sql), params: (params ?? []) as unknown[] })
    return { rows }
  })
  return { db: db as unknown as Database, captured }
}

/**
 * All seven methods that touch the relations table, called the way a caller that FORGOT the
 * guard calls them: the tenant argument left off, or left falsy.
 */
const calls: Array<[string, (db: Database, tenantId?: string) => Promise<unknown>]> = [
  ['findBySourceEntry', (db, t) => relationsRepository.findBySourceEntry(db, 'e1', 'tags', t)],
  [
    'findBySourceEntries',
    (db, t) => relationsRepository.findBySourceEntries(db, ['e1'], ['tags'], t),
  ],
  ['findByTargetEntry', (db, t) => relationsRepository.findByTargetEntry(db, 'e2', t)],
  [
    'findBySourceEntryAndField',
    (db, t) => relationsRepository.findBySourceEntryAndField(db, 'e1', 'tags', t),
  ],
  [
    'countBySourceEntryAndField',
    (db, t) => relationsRepository.countBySourceEntryAndField(db, 'e1', 'tags', t),
  ],
  ['unlink', (db, t) => relationsRepository.unlink(db, 'r1', t)],
  [
    'unlinkByEntries',
    (db, t) => relationsRepository.unlinkByEntries(db, 'e1', 'e2', 'tags', t),
  ],
]

const falsyScopes: Array<[string, string | undefined]> = [
  ['an omitted scope', undefined],
  ['an empty-string scope', ''],
]

describe('R8-λ2 relations reads are fail-CLOSED on tenant scope', () => {
  for (const [scopeName, scope] of falsyScopes) {
    for (const [method, call] of calls) {
      it(`${method} throws on ${scopeName} and issues no query at all`, async () => {
        const { db, captured } = makeCaptureDb()
        await expect(call(db, scope)).rejects.toThrow(/Tenant scope is required/)
        // Refusing must happen BEFORE the round-trip: a thrown error after the SELECT has
        // already read the fleet, so the absence of the query is the actual assertion.
        expect(captured).toHaveLength(0)
      })
    }
  }

  it('reads and deletes now agree, where the module previously had two conventions', async () => {
    const { db } = makeCaptureDb()
    const settle = async (label: string, call: () => Promise<unknown>) => {
      try {
        await call()
        return `${label}:RESOLVED`
      } catch (err) {
        return `${label}:${err instanceof Error ? 'THREW' : 'NON_ERROR'}`
      }
    }
    const readErrors: string[] = []
    for (const [method, call] of calls.slice(0, 5)) {
      readErrors.push(await settle(method, () => call(db, undefined)))
    }
    const deleteErrors: string[] = []
    for (const [method, call] of calls.slice(5)) {
      deleteErrors.push(await settle(method, () => call(db, undefined)))
    }
    expect(readErrors).toEqual([
      'findBySourceEntry:THREW',
      'findBySourceEntries:THREW',
      'findByTargetEntry:THREW',
      'findBySourceEntryAndField:THREW',
      'countBySourceEntryAndField:THREW',
    ])
    expect(deleteErrors).toEqual(['unlink:THREW', 'unlinkByEntries:THREW'])
  })

  it('an empty source id list is refused too, not treated as implicitly safe', async () => {
    const { db, captured } = makeCaptureDb()
    await expect(relationsRepository.findBySourceEntries(db, [], ['tags'])).rejects.toThrow(
      /Tenant scope is required/
    )
    expect(captured).toHaveLength(0)
  })
})

describe('R8-λ2 a given scope is always enforced', () => {
  it('emits a tenant predicate and binds the scope on all seven methods', async () => {
    const { db, captured } = makeCaptureDb()
    await relationsRepository.findBySourceEntry(db, 'e1', 'tags', 'tenant-a')
    await relationsRepository.findBySourceEntries(db, ['e1'], ['tags'], 'tenant-a')
    await relationsRepository.findByTargetEntry(db, 'e2', 'tenant-a')
    await relationsRepository.findBySourceEntryAndField(db, 'e1', 'tags', 'tenant-a')
    await relationsRepository.countBySourceEntryAndField(db, 'e1', 'tags', 'tenant-a')
    await relationsRepository.unlink(db, 'r1', 'tenant-a')
    await relationsRepository.unlinkByEntries(db, 'e1', 'e2', 'tags', 'tenant-a')

    expect(captured).toHaveLength(7)
    for (const query of captured) {
      expect(query.sql).toMatch(/tenant_?id/i)
      expect(query.params).toContain('tenant-a')
    }
  })

  it('isolates two tenants that both hold rows for the same source entry id, on real SQL', async () => {
    // `entries.id` is globally unique, so the realistic cross-tenant read is a relation row
    // STAMPED to another tenant for the same sourceEntryId (tenantId is denormalized from the
    // source collection, so a stamping bug or a shared id in an import produces exactly this
    // shape). An unscoped `WHERE sourceEntryId = ?` returns both rows; the scoped read must
    // return only its own.
    const harness: RealD1Harness = await createRealD1()
    try {
      const db: Database = createDb(harness.db)
      const now = '2026-07-01T00:00:00.000Z'
      for (const tenant of ['tenant-a', 'tenant-b']) {
        await db.insert(collections).values({
          id: `col-${tenant}`,
          tenantId: tenant,
          name: tenant,
          slug: tenant,
          singleton: false,
          fields: [],
          defaultLocale: 'en',
          supportedLocales: ['en'],
          createdAt: now,
          updatedAt: now,
        })
        await db.insert(entries).values([
          {
            id: `post-${tenant}`,
            collectionId: `col-${tenant}`,
            slug: `post-${tenant}`,
            status: 'published',
            data: {},
            version: 1,
            tenantId: tenant,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: `target-${tenant}`,
            collectionId: `col-${tenant}`,
            slug: `target-${tenant}`,
            status: 'published',
            data: {},
            version: 1,
            tenantId: tenant,
            createdAt: now,
            updatedAt: now,
          },
        ])
      }
      await db.insert(relations).values([
        {
          id: 'rel-mine',
          sourceEntryId: 'post-tenant-a',
          targetEntryId: 'target-tenant-a',
          sourceCollectionId: 'col-tenant-a',
          targetCollectionId: 'col-tenant-a',
          relationType: 'many-to-many',
          fieldName: 'tags',
          sortOrder: 0,
          tenantId: 'tenant-a',
          createdAt: now,
          updatedAt: now,
        },
        {
          // Same sourceEntryId, stamped to the OTHER tenant: this is the row that used to
          // be readable, and the row an unscoped read would hand back.
          id: 'rel-foreign',
          sourceEntryId: 'post-tenant-a',
          targetEntryId: 'target-tenant-b',
          sourceCollectionId: 'col-tenant-b',
          targetCollectionId: 'col-tenant-b',
          relationType: 'many-to-many',
          fieldName: 'tags',
          sortOrder: 0,
          tenantId: 'tenant-b',
          createdAt: now,
          updatedAt: now,
        },
      ])

      const a: Array<{ id: string; targetEntryId: string }> = await relationsRepository.findBySourceEntries(
        db,
        ['post-tenant-a'],
        ['tags'],
        'tenant-a'
      )
      const b: Array<{ id: string; targetEntryId: string }> = await relationsRepository.findBySourceEntries(
        db,
        ['post-tenant-a'],
        ['tags'],
        'tenant-b'
      )
      expect(a.map((r) => r.id)).toEqual(['rel-mine'])
      expect(b.map((r) => r.id)).toEqual(['rel-foreign'])
      expect(a.map((r) => r.targetEntryId)).not.toContain('target-tenant-b')

      // The one-to-one cardinality gate is scoped the same way: an unscoped count could
      // refuse a legitimate link because ANOTHER tenant holds a row for the same
      // source+field.
      await expect(
        relationsRepository.countBySourceEntryAndField(db, 'post-tenant-a', 'tags')
      ).rejects.toThrow(/Tenant scope is required/)
      expect(
        await relationsRepository.countBySourceEntryAndField(db, 'post-tenant-a', 'tags', 'tenant-a')
      ).toBe(1)
      expect(
        await relationsRepository.countBySourceEntryAndField(db, 'post-tenant-a', 'tags', 'tenant-b')
      ).toBe(1)
    } finally {
      harness.close()
    }
  })
})
