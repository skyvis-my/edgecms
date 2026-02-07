import { describe, expect, it } from 'bun:test'
import { imagePipeline } from '../../assets/image-pipeline'

describe('imagePipeline', () => {
  it('plans avif/webp variants for images', () => {
    const planned = imagePipeline.planVariants({
      assetId: 'a1',
      mimeType: 'image/png',
      bytes: new Uint8Array([1, 2, 3]),
    })

    expect(planned.some((v) => v.format === 'avif')).toBe(true)
    expect(planned.some((v) => v.format === 'webp')).toBe(true)
  })
})
