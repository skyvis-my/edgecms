import { describe, expect, it } from 'bun:test'
import {
  clampCount,
  clampPage,
  clampPerPage,
  MAX_PAGE_WINDOW,
  parseOptionalPositiveInt,
  parsePositiveInt,
} from '@/shared/utils/pagination'

// These literals restate the permissive form of the idiom each site used before
// it was hoisted here, so a change to a helper cannot silently widen a read.
const COUNT_IDIOM = (value: number | undefined, fallback: number, cap: number) =>
  Math.min(cap, Math.max(1, Number.isFinite(value) ? Math.floor(value as number) : fallback))
const PERPAGE_IDIOM = (value: number | undefined, fallback: number, cap: number) => {
  const perPage = Number.isFinite(value) ? Math.floor(value as number) : fallback
  return Math.min(cap, Math.max(1, perPage || fallback))
}
const PAGE_IDIOM = (page: number | undefined, perPage: number) => {
  const safe = Number.isFinite(page) ? Math.floor(page as number) : 1
  const maxPage = Math.max(1, Math.floor(MAX_PAGE_WINDOW / Math.max(1, perPage)))
  return Math.min(Math.max(1, safe || 1), maxPage)
}

const HOSTILE = [-1, 0, 0.5, 2.9, NaN, -Infinity, Infinity, 1e9, -Number.MAX_VALUE]

describe('shared pagination clamps', () => {
  it('clampCount matches the inlined repository idiom for every hostile bound', () => {
    for (const value of [...HOSTILE, 50, 100, 101, undefined]) {
      expect(clampCount(value, 50, 100)).toBe(COUNT_IDIOM(value, 50, 100))
      expect(clampCount(value, 200, 500)).toBe(COUNT_IDIOM(value, 200, 500))
    }
  })

  it('clampPerPage matches the inlined page-size idiom', () => {
    for (const value of [...HOSTILE, 20, 100, 150, undefined]) {
      expect(clampPerPage(value, 20, 100)).toBe(PERPAGE_IDIOM(value, 20, 100))
    }
    // A zero page size is meaningless in a query string, so it means "default".
    expect(clampPerPage(0)).toBe(20)
    expect(clampPerPage(undefined)).toBe(20)
    expect(clampPerPage(2.9)).toBe(2)
    expect(clampPerPage(1e9)).toBe(100)
  })

  it('clampPage keeps page * perPage inside the offset window', () => {
    for (const perPage of [1, 20, 100]) {
      for (const page of [...HOSTILE, 1, 2, undefined]) {
        const bound = clampPage(page, perPage)
        expect(bound).toBe(PAGE_IDIOM(page, perPage))
        expect(bound * perPage).toBeLessThanOrEqual(MAX_PAGE_WINDOW)
      }
    }
    expect(clampPage(1e9, 100)).toBe(100)
    expect(clampPage(NaN, 20)).toBe(1)
  })

  it('query-string parsers never let NaN reach a bound', () => {
    for (const raw of ['abc', '', '0', '-5', ' ', undefined]) {
      expect(parseOptionalPositiveInt(raw)).toBeUndefined()
      expect(parsePositiveInt(raw, 20)).toBe(20)
    }
    expect(parseOptionalPositiveInt('7')).toBe(7)
    expect(parseOptionalPositiveInt('7.9')).toBe(7)
    // parseInt stops at the exponent, so `1e3` is 1 rather than 1000 or NaN.
    expect(parseOptionalPositiveInt('1e3')).toBe(1)
    expect(parsePositiveInt(undefined, 3)).toBe(3)
  })
})
