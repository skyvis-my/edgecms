import { describe, expect, it } from 'bun:test'

const { generateWeakETag } = await import(`./etag?bypass=${Date.now()}`)

// These expectations are golden hashes of the CURRENT implementation. They pin
// the exact FNV-1a output so refactors that reshape branching (without changing
// the derived marker) keep passing, while any behaviour drift fails loudly.
describe('generateWeakETag', () => {
  it('uses generatedAt as the marker when present', () => {
    expect(generateWeakETag('t:global:c:posts', { generatedAt: '2024-01-01T00:00:00.000Z' })).toBe(
      'W/"abcf505c"'
    )
  })

  it('prefers entry.updatedAt over entry.version', () => {
    expect(generateWeakETag('t:global:c:posts:1', { entry: { id: 'e1', updatedAt: '2024-02-02' } })).toBe(
      'W/"fe0a28f7"'
    )
    expect(generateWeakETag('t:global:c:posts:1', { entry: { id: 'e1', version: 7 } })).toBe(
      'W/"593ecbbe"'
    )
  })

  it('hashes the entries marker (total fallback + per-item keys)', () => {
    expect(
      generateWeakETag('t:global:c:posts', {
        entries: [{ id: 'a', updatedAt: 'u1' }, { id: 'b', version: 3 }, 'raw', null],
        total: 9,
      })
    ).toBe('W/"58b9b9a3"')
    expect(generateWeakETag('t:global:c:posts', { entries: [{ id: 'a' }], total: 1 })).toBe(
      'W/"225f73f8"'
    )
    expect(generateWeakETag('t:e', { entries: [] })).toBe('W/"e47486fe"')
  })

  it('only includes the first 25 entries in the item keys', () => {
    const head = Array.from({ length: 25 }, (_, i) => ({ id: `h${i}`, updatedAt: `u${i}` }))
    const withTailA = [...head, { id: 'x1', updatedAt: 'xa' }, { id: 'x2', updatedAt: 'xb' }]
    const withTailB = [...head, { id: 'y1', updatedAt: 'ya' }, { id: 'y2', updatedAt: 'yb' }]
    // The entries branch needs an object payload; a bare array falls through to
    // the JSON.stringify branch and hashes every item.
    const hash = (list: unknown[]) => generateWeakETag('t:cap', { entries: list })
    // Same length (27) and same first 25 → identical hash regardless of the tail.
    expect(hash(withTailA)).toBe(hash(withTailB))
    // Same first 25 but different length → different hash (entries.length is in the marker).
    expect(hash(withTailA)).not.toBe(hash(head))
  })

  it('falls back to full JSON.stringify for plain objects', () => {
    expect(generateWeakETag('t:x', { other: 'fallback-json' })).toBe('W/"6ce828c6"')
    expect(generateWeakETag('t:x', {})).toBe('W/"bd416661"')
  })

  it('stringifies scalar/null payloads', () => {
    expect(generateWeakETag('t:global:a:1', 'plain-string')).toBe('W/"f0dd598c"')
    expect(generateWeakETag('t:x', null)).toBe('W/"4c934f99"')
    expect(generateWeakETag('t:x', undefined)).toBe('W/"4c934f99"')
    expect(generateWeakETag('t:x', 42)).toBe('W/"f7be35ff"')
  })

  it('is deterministic and weak-formatted', () => {
    const a = generateWeakETag('tag', { generatedAt: 'now' })
    expect(a).toBe(generateWeakETag('tag', { generatedAt: 'now' }))
    expect(a).toMatch(/^W\/"[0-9a-f]+"$/)
  })
})
