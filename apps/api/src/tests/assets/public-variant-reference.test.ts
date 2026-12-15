/**
 * Public asset delivery must be gated on published references.
 *
 * Assets had no visibility column: any live tenant asset was served
 * anonymously by slug+UUID with year-long immutable caching, including
 * media uploaded for drafts. Only assets referenced by publicly visible
 * entries (id or filename in entry data) may resolve publicly; draft-only
 * assets must 404 through both resolution paths.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { assetsRepository } from '@/assets/assets.repository'
import { assetsService } from '@/assets/assets.service'

const NOW = '2026-01-01T00:00:00.000Z'
const TENANT = 'tenant-a'

let harness: RealD1Harness
let db: Database

const fakeR2 = {
  get: async () => ({
    body: new ReadableStream(),
    httpMetadata: { contentType: 'image/webp' },
  }),
} as unknown as R2Bucket

async function seedAsset(id: string, filename: string) {
  await assetsRepository.createAsset(db, {
    id,
    tenantId: TENANT,
    filename,
    mimeType: 'image/webp',
    size: 1024,
    originalKey: `tenants/${TENANT}/${id}/original`,
    createdAt: NOW,
    updatedAt: NOW,
  })
  await assetsRepository.createVariants(db, [
    {
      id: `${id}-thumb-webp`,
      assetId: id,
      variant: 'thumbnail',
      format: 'webp',
      objectKey: `tenants/${TENANT}/${id}/thumbnail.webp`,
      createdAt: NOW,
    },
  ])
}

beforeAll(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await collectionsRepository.create(db, {
    id: 'col-a',
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await seedAsset('asset-pub', 'public.jpg')
  await seedAsset('asset-draft', 'draft-only.jpg')
  await entriesRepository.create(db, {
    id: 'e-pub',
    collectionId: 'col-a',
    slug: 'pub-post',
    status: 'published',
    data: { image: `/api/public/assets/asset-pub/thumbnail/webp` },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })
  await entriesRepository.create(db, {
    id: 'e-draft',
    collectionId: 'col-a',
    slug: 'draft-post',
    status: 'draft',
    data: { image: `/api/public/assets/asset-draft/thumbnail/webp` },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })
})

afterAll(() => {
  harness?.close()
})

describe('public asset published-reference gate', () => {
  it('serves variants for assets referenced by published entries', async () => {
    const variant = await assetsService.getPublicVariant(
      db,
      fakeR2,
      'asset-pub',
      'thumbnail',
      'webp',
      TENANT
    )
    expect(variant).not.toBeNull()

    const resolved = await assetsService.resolvePublicVariant(
      db,
      'asset-pub',
      'thumbnail',
      'image/webp',
      TENANT
    )
    expect(resolved.success).toBe(true)
  })

  it('refuses draft-only assets through both resolution paths', async () => {
    const variant = await assetsService.getPublicVariant(
      db,
      fakeR2,
      'asset-draft',
      'thumbnail',
      'webp',
      TENANT
    )
    expect(variant).toBeNull()

    const resolved = await assetsService.resolvePublicVariant(
      db,
      'asset-draft',
      'thumbnail',
      'image/webp',
      TENANT
    )
    expect(resolved.success).toBe(false)
  })
})
