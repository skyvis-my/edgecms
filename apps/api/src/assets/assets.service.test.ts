import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

vi.mock('./assets.repository', () => ({
  assetsRepository: {
    createAsset: vi.fn(),
    createVariants: vi.fn(),
    findAll: vi.fn(),
    findById: vi.fn(),
    findVariant: vi.fn(),
  },
}))

import { assetsRepository } from './assets.repository'
import { assetsService } from './assets.service'

const mockRepo = assetsRepository as unknown as {
  createAsset: ReturnType<typeof vi.fn>
  createVariants: ReturnType<typeof vi.fn>
  findAll: ReturnType<typeof vi.fn>
  findById: ReturnType<typeof vi.fn>
  findVariant: ReturnType<typeof vi.fn>
}

describe('assetsService', () => {
  const db = {} as Database
  const r2 = {
    put: vi.fn(),
    get: vi.fn(),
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

  it('getPublicVariant resolves variant and returns object', async () => {
    mockRepo.findVariant.mockResolvedValue({ objectKey: 'assets/a1/thumb.webp', variant: 'thumb' })
    ;(r2.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      body: new ReadableStream(),
      httpMetadata: { contentType: 'image/webp' },
    })

    const result = await assetsService.getPublicVariant(db, r2, 'a1', 'thumb', 'webp')
    expect(result?.variant.variant).toBe('thumb')
  })
})
