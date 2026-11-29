import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { assetsRepository } from '@/assets/assets.repository'

/**
 * Tenant isolation proof against a REAL SQLite database built from the actual
 * Drizzle migrations (apps/api/drizzle/migrations/*.sql), not hand-written DDL
 * and not the null-object D1 mock.
 *
 * Every repository call passes an EXPLICIT tenant scope ('t1' / 't2' / 'global').
 * This keeps the isolation assertions stable while the app-layer wave converts
 * repositories from fail-open (undefined -> 'global') to fail-closed (undefined
 * throws): the cross-tenant guarantees below hold either way, and a repository
 * that drops its tenant predicate would return another tenant's row and FAIL.
 *
 * The invariant under test: a scoped read/write must NEVER touch a row owned by
 * a different tenant. Cross-tenant reads return undefined/empty; cross-tenant
 * writes affect nothing and leave the victim row intact.
 */

const NOW = '2026-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

async function seed() {
  // Collections for two tenants + global.
  for (const [id, tenantId, slug] of [
    ['col-t1', 't1', 'posts-t1'],
    ['col-t2', 't2', 'posts-t2'],
    ['col-global', 'global', 'posts-global'],
  ] as const) {
    await collectionsRepository.create(db, {
      id,
      tenantId,
      name: 'Posts',
      slug,
      fields: [],
      supportedLocales: ['en'],
      createdAt: NOW,
      updatedAt: NOW,
    })
  }
  // Entries inherit tenant via their collection (join-scoped).
  for (const [id, collectionId, slug] of [
    ['entry-t1', 'col-t1', 'hello-t1'],
    ['entry-t2', 'col-t2', 'hello-t2'],
    ['entry-global', 'col-global', 'hello-global'],
  ] as const) {
    await entriesRepository.create(db, {
      id,
      collectionId,
      slug,
      status: 'draft',
      data: {},
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
    })
  }
  // Assets carry tenant_id directly.
  for (const [id, tenantId] of [
    ['asset-t1', 't1'],
    ['asset-t2', 't2'],
    ['asset-global', 'global'],
  ] as const) {
    await assetsRepository.createAsset(db, {
      id,
      tenantId,
      filename: 'img.png',
      mimeType: 'image/png',
      size: 10,
      originalKey: `media/${id}.png`,
      createdAt: NOW,
      updatedAt: NOW,
    })
  }
}

beforeAll(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seed()
})

afterAll(() => {
  harness?.close()
})

describe('entries tenant isolation (real SQL)', () => {
  it('findById returns the row for the owning tenant', async () => {
    await expect(entriesRepository.findById(db, 'entry-t1', 't1')).resolves.toMatchObject({
      id: 'entry-t1',
    })
  })

  it('findById returns undefined for a cross-tenant read (404-equivalent)', async () => {
    await expect(entriesRepository.findById(db, 'entry-t1', 't2')).resolves.toBeUndefined()
    await expect(entriesRepository.findById(db, 'entry-t2', 't1')).resolves.toBeUndefined()
    // A non-global tenant must not see global rows either.
    await expect(entriesRepository.findById(db, 'entry-global', 't1')).resolves.toBeUndefined()
  })

  it('findAll never leaks across tenants', async () => {
    const t1 = await entriesRepository.findAll(db, { tenantId: 't1' })
    expect(t1.rows.map((r) => r.id).sort()).toEqual(['entry-t1'])
    const t2 = await entriesRepository.findAll(db, { tenantId: 't2' })
    expect(t2.rows.map((r) => r.id).sort()).toEqual(['entry-t2'])
    const global = await entriesRepository.findAll(db, { tenantId: 'global' })
    expect(global.rows.map((r) => r.id).sort()).toEqual(['entry-global'])
  })

  it('findByIds excludes cross-tenant ids from a batch read', async () => {
    const rows = await entriesRepository.findByIds(db, ['entry-t1', 'entry-t2'], 't2')
    expect(rows.map((r) => r.id)).toEqual(['entry-t2'])
    const globalRows = await entriesRepository.findByIds(
      db,
      ['entry-t1', 'entry-t2', 'entry-global'],
      'global'
    )
    expect(globalRows.map((r) => r.id)).toEqual(['entry-global'])
  })

  it('findByCollectionAndSlug is tenant-scoped', async () => {
    await expect(
      entriesRepository.findByCollectionAndSlug(db, 'col-t1', 'hello-t1', 't1')
    ).resolves.toMatchObject({ id: 'entry-t1' })
    await expect(
      entriesRepository.findByCollectionAndSlug(db, 'col-t1', 'hello-t1', 't2')
    ).resolves.toBeUndefined()
  })

  it('cross-tenant update affects nothing and leaves the victim row intact', async () => {
    const result = await entriesRepository.update(db, 'entry-t1', { slug: 'hacked' }, 't2')
    expect(result).toBeUndefined()
    // Victim row unchanged when read with its owning scope.
    await expect(entriesRepository.findById(db, 'entry-t1', 't1')).resolves.toMatchObject({
      slug: 'hello-t1',
    })
  })

  it('cross-tenant delete returns false and leaves the victim row intact', async () => {
    const deleted = await entriesRepository.deleteById(db, 'entry-t1', 't2')
    expect(deleted).toBe(false)
    await expect(entriesRepository.findById(db, 'entry-t1', 't1')).resolves.toMatchObject({
      id: 'entry-t1',
    })
  })

  it('same-tenant update succeeds (proves the write path is not over-blocked)', async () => {
    const updated = await entriesRepository.update(db, 'entry-t2', { slug: 'updated-t2' }, 't2')
    expect(updated).toMatchObject({ id: 'entry-t2', slug: 'updated-t2' })
  })
})

describe('collections tenant isolation (real SQL)', () => {
  it('findById returns undefined for cross-tenant reads', async () => {
    await expect(collectionsRepository.findById(db, 'col-t1', 't1')).resolves.toMatchObject({
      id: 'col-t1',
    })
    await expect(collectionsRepository.findById(db, 'col-t1', 't2')).resolves.toBeUndefined()
  })

  it('findAll is tenant-scoped (explicit global reads only global rows)', async () => {
    const t1 = await collectionsRepository.findAll(db, 't1')
    expect(t1.map((r) => r.id)).toEqual(['col-t1'])
    const global = await collectionsRepository.findAll(db, 'global')
    expect(global.map((r) => r.id)).toEqual(['col-global'])
  })

  it('findBySlug cannot resolve another tenant\'s slug', async () => {
    await expect(collectionsRepository.findBySlug(db, 'posts-t1', 't1')).resolves.toMatchObject({
      id: 'col-t1',
    })
    await expect(collectionsRepository.findBySlug(db, 'posts-t1', 't2')).resolves.toBeUndefined()
  })

  it('cross-tenant update/delete affect nothing', async () => {
    await expect(
      collectionsRepository.update(db, 'col-t1', { name: 'Hacked' }, 't2')
    ).resolves.toBeUndefined()
    await expect(collectionsRepository.deleteById(db, 'col-t1', 't2')).resolves.toBe(false)
    await expect(collectionsRepository.findById(db, 'col-t1', 't1')).resolves.toMatchObject({
      name: 'Posts',
    })
  })
})

describe('assets tenant isolation (real SQL)', () => {
  it('findById returns undefined for cross-tenant reads', async () => {
    await expect(assetsRepository.findById(db, 'asset-t1', 't1')).resolves.toMatchObject({
      id: 'asset-t1',
    })
    await expect(assetsRepository.findById(db, 'asset-t1', 't2')).resolves.toBeUndefined()
  })

  it('findAll is tenant-scoped', async () => {
    const t1 = await assetsRepository.findAll(db, 't1')
    expect(t1.map((r) => r.id)).toEqual(['asset-t1'])
    const global = await assetsRepository.findAll(db, 'global')
    expect(global.map((r) => r.id)).toEqual(['asset-global'])
  })

  it('findByIds excludes cross-tenant ids', async () => {
    const rows = await assetsRepository.findByIds(db, ['asset-t1', 'asset-t2'], 't2')
    expect(rows.map((r) => r.id)).toEqual(['asset-t2'])
  })

  it('cross-tenant soft-delete and hard-delete affect nothing', async () => {
    await expect(assetsRepository.softDeleteByIds(db, ['asset-t1'], 't2')).resolves.toEqual([])
    await expect(assetsRepository.deleteByIds(db, ['asset-t1'], 't2')).resolves.toEqual([])
    await expect(assetsRepository.findById(db, 'asset-t1', 't1')).resolves.toMatchObject({
      id: 'asset-t1',
    })
  })

  it('cross-tenant updateFilename affects nothing', async () => {
    await expect(
      assetsRepository.updateFilename(db, 'asset-t1', 'hacked.png', 't2')
    ).resolves.toBeUndefined()
    await expect(assetsRepository.findById(db, 'asset-t1', 't1')).resolves.toMatchObject({
      filename: 'img.png',
    })
  })

  it('createAsset defaults omitted tenantId to global (write-scope default)', async () => {
    // The Drizzle column is now fail-closed (notNull, no DB default), but the
    // repository still applies `data.tenantId ?? 'global'` at runtime. Cast the
    // insert to exercise that repo-level default with tenantId omitted.
    const created = await assetsRepository.createAsset(db, {
      id: 'asset-default',
      filename: 'hero.png',
      mimeType: 'image/png',
      size: 128,
      originalKey: 'media/hero.png',
      createdAt: NOW,
      updatedAt: NOW,
    } as Parameters<typeof assetsRepository.createAsset>[1])
    expect(created.tenantId).toBe('global')
    // The defaulted row is visible to global scope, not to a named tenant.
    await expect(assetsRepository.findById(db, 'asset-default', 'global')).resolves.toMatchObject({
      id: 'asset-default',
    })
    await expect(assetsRepository.findById(db, 'asset-default', 't1')).resolves.toBeUndefined()
  })
})