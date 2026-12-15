import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { createChainableDb } from '../helpers/chainable-db'

const { assetsRepository } = (await import(`../../assets/assets.repository`)) as any

describe('assetsRepository', () => {
  beforeEach(() => vi.clearAllMocks())

  it('creates and fetches assets/variants', async () => {
    const asset = { id: 'a1', filename: 'x.png' }
    const variant = { id: 'v1', assetId: 'a1', variant: 'md', format: 'webp' }
    const db = createChainableDb({
      returningResult: [asset],
      selectResults: [[asset], [variant], [asset], [variant], [asset], [variant], [asset]],
      // findVariant branches on the presence of innerJoin; this asserts the mock-select path.
      omitInnerJoin: true,
    })

    const created = await assetsRepository.createAsset(db as unknown as Database, {
      id: 'a1',
      filename: 'x.png',
      mimeType: 'image/png',
      size: 1,
      originalKey: 'k',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    expect(created).toEqual(asset)

    await assetsRepository.createVariants(db as unknown as Database, [
      {
        id: 'v1',
        assetId: 'a1',
        variant: 'md',
        format: 'webp',
        objectKey: 'k',
        width: null,
        height: null,
        createdAt: new Date().toISOString(),
      },
    ])

    const byId = await assetsRepository.findById(db as unknown as Database, 'a1', 'global')
    expect(byId).toBeDefined()

    const matchedVariant = await assetsRepository.findVariant(
      db as unknown as Database,
      'a1',
      'md',
      'webp',
      'global'
    )
    expect(matchedVariant).toEqual(variant)

    const updated = await assetsRepository.updateFilename(
      db as unknown as Database,
      'a1',
      'folder/x.png',
      'global'
    )
    expect(updated).toBeDefined()

    const deletedIds = await assetsRepository.deleteByIds(db as unknown as Database, ['a1'], 'global')
    expect(deletedIds).toEqual(['a1'])
  })

  it('softDeleteByIds marks assets deleted and returns affected ids', async () => {
    const db = createChainableDb({
      selectResults: [[{ id: 'a1' }]],
    })

    const deletedIds = await assetsRepository.softDeleteByIds(db as unknown as Database, ['a1'], 'global')

    expect(deletedIds).toEqual(['a1'])
    expect((db.update as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0)
  })

  it('findById returns undefined for filtered rows (e.g. soft-deleted assets)', async () => {
    const db = createChainableDb({
      selectResults: [[]],
    })

    const result = await assetsRepository.findById(db as unknown as Database, 'soft-deleted', 'global')
    expect(result).toBeUndefined()
  })

  it('findCurrentById returns the scoped asset row without a variants read', async () => {
    const asset = { id: 'a1', tenantId: 'global', filename: 'x.png' }
    const db = createChainableDb({
      selectResults: [[asset]],
    })

    const result = await assetsRepository.findCurrentById(db as unknown as Database, 'a1', 'global')
    expect(result).toEqual(asset)
    expect(result).not.toHaveProperty('variants')
  })

  it('findCurrentById returns undefined for filtered rows (e.g. soft-deleted assets)', async () => {
    const db = createChainableDb({
      selectResults: [[]],
    })

    const result = await assetsRepository.findCurrentById(
      db as unknown as Database,
      'soft-deleted',
      'global'
    )
    expect(result).toBeUndefined()
  })

  it('persists blurhash and dimensions on assets', async () => {
    const now = new Date().toISOString()
    const createdRows = [
      {
        id: 'a1',
        tenantId: 'global',
        filename: 'a.jpg',
        mimeType: 'image/jpeg',
        size: 123,
        originalKey: 'k',
        width: 640,
        height: 480,
        blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
        createdAt: now,
        updatedAt: now,
      },
    ]
    const db = createChainableDb({
      returningResult: createdRows,
    })

    const created = await assetsRepository.createAsset(db as unknown as Database, createdRows[0]!)
    expect(created.blurhash).toBeTruthy()
    expect(created.width).toBe(640)
    expect(created.height).toBe(480)
  })
})

describe('assetsRepository tenant scope and batch caps (W4-03)', () => {
  it('throws fail-closed when tenant scope is omitted', async () => {
    const db = createChainableDb({})
    await expect(assetsRepository.findById(db as unknown as Database, 'a1')).rejects.toThrow(
      'Tenant scope is required'
    )
  })

  it('throws when a batch exceeds 100 ids (repository backstop)', async () => {
    const db = createChainableDb({})
    const ids = Array.from({ length: 101 }, (_, i) => `a${i}`)
    await expect(
      assetsRepository.findByIds(db as unknown as Database, ids, 'global')
    ).rejects.toThrow('Maximum 100 IDs per batch request')
    await expect(
      assetsRepository.deleteByIds(db as unknown as Database, ids, 'global')
    ).rejects.toThrow('Maximum 100 IDs per batch request')
    await expect(
      assetsRepository.softDeleteByIds(db as unknown as Database, ids, 'global')
    ).rejects.toThrow('Maximum 100 IDs per batch request')
  })
})
