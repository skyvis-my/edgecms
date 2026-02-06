import { describe, expect, it } from 'bun:test'

const { normalizeEdenResponse } = await import(`./eden-client?bypass=${Date.now()}`)

describe('normalizeEdenResponse', () => {
  it('returns data payload for successful response', () => {
    const result = normalizeEdenResponse<{ id: string }>({
      data: { id: '1' },
      error: null,
    })

    expect(result).toEqual({ id: '1' })
  })
})
