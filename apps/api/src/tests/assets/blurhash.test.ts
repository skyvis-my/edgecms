import { describe, expect, it } from 'bun:test'
import { encodeBlurhash } from '../../assets/blurhash'

describe('encodeBlurhash', () => {
  it('encodes blurhash from RGBA data', () => {
    const data = new Uint8ClampedArray(4 * 4 * 4)
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 255
      data[i + 1] = 120
      data[i + 2] = 64
      data[i + 3] = 255
    }
    const hash = encodeBlurhash(data, 4, 4)
    expect(hash.length).toBeGreaterThan(10)
  })
})
