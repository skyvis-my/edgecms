import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

vi.mock('../../assets/assets.repository', () => ({
  assetsRepository: {
    createAsset: vi.fn(),
    createVariants: vi.fn(),
    findAll: vi.fn(),
    findById: vi.fn(),
    findVariant: vi.fn(),
    updateFilename: vi.fn(),
    findByIds: vi.fn(),
    deleteByIds: vi.fn(),
  },
}))

import { assetsRepository } from '../../assets/assets.repository'

const { assetsService } = await import(`../../assets/assets.service?bypass=${Date.now()}`)

const mockRepo = assetsRepository as unknown as {
  createAsset: ReturnType<typeof vi.fn>
  createVariants: ReturnType<typeof vi.fn>
  findAll: ReturnType<typeof vi.fn>
  findById: ReturnType<typeof vi.fn>
  findVariant: ReturnType<typeof vi.fn>
  updateFilename: ReturnType<typeof vi.fn>
  findByIds: ReturnType<typeof vi.fn>
  deleteByIds: ReturnType<typeof vi.fn>
}

describe('assetsService', () => {
  const db = {} as Database
  const r2 = {
    put: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
  } as unknown as R2Bucket

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('upload stores metadata and variants', async () => {
    mockRepo.createAsset.mockResolvedValue({ id: 'a1' })
    mockRepo.findById.mockResolvedValue({ id: 'a1', variants: [{ id: 'v1' }] })

    const base64 = btoa('hello')
    const result = await assetsService.upload(db, r2, {
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      contentBase64: base64,
      variants: [{ variant: 'thumb', format: 'webp', width: 120, height: 120 }],
    })

    expect(r2.put).toHaveBeenCalledTimes(2)
    expect(mockRepo.createAsset).toHaveBeenCalled()
    expect(mockRepo.createVariants).toHaveBeenCalled()
    expect(result?.id).toBe('a1')
  })

  it('upload uses tenant-prefixed object keys for tenant-scoped uploads', async () => {
    mockRepo.createAsset.mockResolvedValue({ id: 'a1' })
    mockRepo.findById.mockResolvedValue({ id: 'a1', variants: [{ id: 'v1' }] })

    const result = await assetsService.upload(
      db,
      r2,
      {
        filename: 'hero banner.jpg',
        mimeType: 'image/jpeg',
        contentBase64: btoa('hello'),
        variants: [{ variant: 'thumb', format: 'webp' }],
      },
      'tenant-acme'
    )

    expect(mockRepo.createAsset).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        originalKey: expect.stringContaining('tenants/tenant-acme/assets/'),
      })
    )
    expect(r2.put).toHaveBeenCalledWith(
      expect.stringContaining('tenants/tenant-acme/assets/'),
      expect.any(Uint8Array),
      expect.any(Object)
    )
    expect(result?.id).toBe('a1')
  })

  it('getPublicVariant resolves variant and returns object', async () => {
    mockRepo.findVariant.mockResolvedValue({ objectKey: 'assets/a1/thumb.webp', variant: 'thumb' })
    ;(r2.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      body: new ReadableStream(),
      httpMetadata: { contentType: 'image/webp' },
    })

    const result = await assetsService.getPublicVariant(db, r2, 'a1', 'thumb', 'webp')
    expect(result?.variant.variant).toBe('thumb')
  })

  it('updateFilename trims separators and updates an asset path', async () => {
    mockRepo.updateFilename.mockResolvedValue({ id: 'a1', filename: 'marketing/hero.jpg' })

    const result = await assetsService.updateFilename(db, 'a1', '/marketing//hero.jpg')

    expect(mockRepo.updateFilename).toHaveBeenCalledWith(db, 'a1', 'marketing/hero.jpg', 'global')
    expect(result?.filename).toBe('marketing/hero.jpg')
  })

  it('deleteMany removes R2 objects and deletes matching assets', async () => {
    mockRepo.findByIds.mockResolvedValueOnce([
      {
        id: 'a1',
        originalKey: 'assets/original/a1.jpg',
        variants: [{ objectKey: 'assets/variants/a1.webp' }],
      },
    ])
    mockRepo.deleteByIds.mockResolvedValue(['a1'])

    const result = await assetsService.deleteMany(db, r2, ['a1', 'missing'])

    expect(r2.delete).toHaveBeenCalledWith('assets/original/a1.jpg')
    expect(r2.delete).toHaveBeenCalledWith('assets/variants/a1.webp')
    expect(mockRepo.deleteByIds).toHaveBeenCalledWith(db, ['a1'], 'global')
    expect(result).toEqual({ deletedIds: ['a1'] })
  })
})
