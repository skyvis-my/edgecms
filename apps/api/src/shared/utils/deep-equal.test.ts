import { describe, expect, it } from 'bun:test'
import { deepEqualJson } from './deep-equal'

describe('deepEqualJson', () => {
  it('is key-order insensitive for objects', () => {
    expect(deepEqualJson({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true)
  })

  it('detects nested differences', () => {
    expect(deepEqualJson({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false)
    expect(deepEqualJson({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    expect(deepEqualJson({ a: 1, b: 2 }, { a: 1 })).toBe(false)
  })

  it('compares arrays element-wise and by length', () => {
    expect(deepEqualJson([1, [2, 3]], [1, [2, 3]])).toBe(true)
    expect(deepEqualJson([1, 2], [2, 1])).toBe(false)
    expect(deepEqualJson([1], [1, 2])).toBe(false)
    expect(deepEqualJson([], {})).toBe(false)
  })

  it('ignores undefined-valued keys (JSON round-trip parity)', () => {
    expect(deepEqualJson({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(deepEqualJson({ a: 1 }, { a: 1, b: undefined })).toBe(true)
  })

  it('handles primitives and null', () => {
    expect(deepEqualJson(null, null)).toBe(true)
    expect(deepEqualJson(null, {})).toBe(false)
    expect(deepEqualJson('x', 'x')).toBe(true)
    expect(deepEqualJson(1, '1')).toBe(false)
    expect(deepEqualJson(NaN, NaN)).toBe(true)
  })
})
