import { describe, expect, it } from 'bun:test'

const mod = await import(`../../public/query-filter?bypass=${Date.now()}`)
const { parsePublicFilters, hashFilterParams, MAX_VALUE_LEN, MAX_FILTERS } = mod as unknown as {
  parsePublicFilters: (query: Record<string, string | undefined>) => {
    filters: Array<{ field: string; operator: string; value: string | string[] }>
    sort: Array<{ field: string; order: 'asc' | 'desc' }>
    errors: string[]
  }
  hashFilterParams: (
    filters: Array<{ field: string; operator: string; value: string | string[] }>,
    sort: Array<{ field: string; order: 'asc' | 'desc' }>
  ) => Promise<string>
  MAX_VALUE_LEN: number
  MAX_FILTERS: number
}

const eq = (field: string, value: string) => ({ field, operator: 'eq' as const, value })

describe('d4: snapshot filter-hash is not attacker-invertible', () => {
  // Evidence, computed against the previous implementation
  // (hash = ((hash << 5) - hash + char) | 0, key = 'q' + Math.abs(hash).toString(36)):
  //   {"f":[{"field":"data.title","operator":"eq","value":"Aa"}],"s":[]} -> qj9miu8
  //   {"f":[{"field":"data.title","operator":"eq","value":"BB"}],"s":[]} -> qj9miu8
  //   {"f":[{"field":"data.title","operator":"eq","value":"aaa"}],"s":[]} -> qv797w1
  //   {"f":[{"field":"data.title","operator":"eq","value":"abB"}],"s":[]} -> qv797w1
  // 'Aa'/'BB' and 'aaa'/'abB' are the classic 31-multiply hashCode collision pairs;
  // because they sit at the same offset in an otherwise identical canonical string,
  // the whole canonical string collides and two different filters share one KV key.
  it('separates the filter values that collide under the 32-bit rolling hash', async () => {
    const aa = await hashFilterParams([eq('data.title', 'Aa')], [])
    const bb = await hashFilterParams([eq('data.title', 'BB')], [])
    expect(aa).not.toBe(bb)

    const aaa = await hashFilterParams([eq('data.title', 'aaa')], [])
    const abB = await hashFilterParams([eq('data.title', 'abB')], [])
    expect(aaa).not.toBe(abB)
  })

  it('derives the key suffix from a SHA-256 digest, not a base-36 32-bit int', async () => {
    const suffix = await hashFilterParams([eq('data.title', 'Aa')], [])
    expect(suffix).toMatch(/^q[0-9a-f]{16}$/)
    expect(suffix.length).toBeLessThanOrEqual(24)
  })

  it('keeps the "none" fast path for no filters and no sorts', async () => {
    expect(await hashFilterParams([], [])).toBe('none')
  })

  it('stays stable for the same filters', async () => {
    const filters = [eq('data.status', 'active')]
    const sort = [{ field: 'createdAt', order: 'desc' as const }]
    expect(await hashFilterParams(filters, sort)).toBe(await hashFilterParams(filters, sort))
  })

  it('gives one key to filters that differ only in condition order', async () => {
    // Filters are AND-ed, so their order is not semantic; two spellings of the
    // same condition set must not mint two keys.
    const a = [eq('data.price', '100'), eq('data.category', 'tech')]
    const b = [eq('data.category', 'tech'), eq('data.price', '100')]
    expect(await hashFilterParams(a, [])).toBe(await hashFilterParams(b, []))
  })

  it('gives one key to a repeated condition and to a reordered IN list', async () => {
    const plain = [eq('data.price', '100')]
    const repeated = [eq('data.price', '100'), eq('data.price', '100')]
    expect(await hashFilterParams(repeated, [])).toBe(await hashFilterParams(plain, []))

    const inList = [{ field: 'data.category', operator: 'in' as const, value: ['a', 'b', 'c'] }]
    const reordered = [{ field: 'data.category', operator: 'in' as const, value: ['c', 'a', 'b'] }]
    expect(await hashFilterParams(reordered, [])).toBe(await hashFilterParams(inList, []))
  })

  it('keeps sort precedence semantic: reordered sorts stay distinct keys', async () => {
    // ORDER BY a, b != ORDER BY b, a — collapsing these would serve the wrong
    // page for a legitimately different query.
    const ab = [
      { field: 'createdAt', order: 'asc' as const },
      { field: 'slug', order: 'asc' as const },
    ]
    const ba = [
      { field: 'slug', order: 'asc' as const },
      { field: 'createdAt', order: 'asc' as const },
    ]
    expect(await hashFilterParams([], ab)).not.toBe(await hashFilterParams([], ba))
  })

  it('does not merge a filter with a different field or operator', async () => {
    const fieldA = await hashFilterParams([eq('data.a', 'x')], [])
    const fieldB = await hashFilterParams([eq('data.b', 'x')], [])
    const neq = await hashFilterParams([{ field: 'data.a', operator: 'neq' as const, value: 'x' }], [])
    expect(fieldA).not.toBe(fieldB)
    expect(fieldA).not.toBe(neq)
  })
})

describe('d4: every filter operator is length-bounded', () => {
  const tooLong = 'x'.repeat(MAX_VALUE_LEN + 1)

  it('rejects an over-long eq value the same way it rejects contains', () => {
    const withinCap = 'x'.repeat(MAX_VALUE_LEN)
    expect(parsePublicFilters({ 'filter[data.title][eq]': withinCap }).filters).toHaveLength(1)

    const eqResult = parsePublicFilters({ 'filter[data.title][eq]': tooLong })
    expect(eqResult.filters).toEqual([])
    expect(eqResult.errors).toEqual([
      `Filter "data.title" with operator "eq" exceeds max length ${MAX_VALUE_LEN}`,
    ])

    const containsResult = parsePublicFilters({ 'filter[data.title][contains]': tooLong })
    expect(containsResult.filters).toEqual([])
    expect(containsResult.errors[0]).toContain(`exceeds max length ${MAX_VALUE_LEN}`)
  })

  it('rejects over-long comparison, range and exists values', () => {
    for (const operator of ['neq', 'gt', 'gte', 'lt', 'lte', 'exists']) {
      const result = parsePublicFilters({ [`filter[data.title][${operator}]`]: tooLong })
      expect(result.filters, operator).toEqual([])
      expect(result.errors, operator).toEqual([
        `Filter "data.title" with operator "${operator}" exceeds max length ${MAX_VALUE_LEN}`,
      ])
    }
  })

  it('rejects an over-long member of an in/not_in list', () => {
    for (const operator of ['in', 'not_in']) {
      const result = parsePublicFilters({ [`filter[data.category][${operator}]`]: `short,${tooLong}` })
      expect(result.filters, operator).toEqual([])
      expect(result.errors, operator).toEqual([
        `Filter "data.category" values exceed max length ${MAX_VALUE_LEN}`,
      ])
    }
  })

  it('keeps the documented caps reachable instead of raising them', () => {
    expect(MAX_VALUE_LEN).toBe(100)
    expect(MAX_FILTERS).toBe(10)
  })
})
