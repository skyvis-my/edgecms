import { describe, expect, it } from 'bun:test'

const { parsePublicFilters, hashFilterParams, enforceSearchAllowlist } = await import(
  `../public/query-filter?bypass=${Date.now()}`
)

describe('parsePublicFilters', () => {
  it('returns empty filters when no query params', () => {
    const result = parsePublicFilters({})
    expect(result.sort).toEqual([])
    expect(result.filters).toEqual([])
    expect(result.errors).toEqual([])
  })

  it('parses sort parameter', () => {
    const result = parsePublicFilters({ sort: 'createdAt' })
    expect(result.sort).toEqual([{ field: 'createdAt', order: 'asc' }])
  })

  it('parses sort with desc prefix', () => {
    const result = parsePublicFilters({ sort: '-updatedAt' })
    expect(result.sort).toEqual([{ field: 'updatedAt', order: 'desc' }])
  })

  it('rejects sort on disallowed fields', () => {
    const result = parsePublicFilters({ sort: 'id' })
    expect(result.sort).toEqual([])
    expect(result.errors).toEqual([
      'Field "id" is not sortable. Allowed top-level fields: createdAt, updatedAt, slug. Use data.fieldName for custom fields.',
    ])
  })

  it('returns combined sort and filter validation errors', () => {
    const result = parsePublicFilters({
      sort: 'unknown',
      'filter[status][invalid_op]': 'draft',
      'filter[title][eq]': 'x',
    })

    expect(result.filters).toEqual([])
    expect(result.sort).toEqual([])
    expect(result.errors).toEqual([
      'Field "unknown" is not sortable. Allowed top-level fields: createdAt, updatedAt, slug. Use data.fieldName for custom fields.',
      'Invalid operator "invalid_op" for field "status". Valid: eq, neq, gt, gte, lt, lte, contains, in, not_in, exists',
      'Field "title" is not filterable. Allowed top-level fields: slug, createdAt, updatedAt, status. Use data.fieldName for custom fields.',
    ])
  })

  it('parses published status filter as equals', () => {
    const result = parsePublicFilters({ 'filter[status]': 'published' })
    expect(result.filters).toEqual([
      { field: 'status', operator: 'eq', value: 'published' },
    ])
  })

  it('rejects public status filters that could expose drafts', () => {
    const result = parsePublicFilters({ 'filter[status]': 'draft' })
    expect(result.filters).toEqual([])
    expect(result.errors).toEqual([
      'Public status filters only support published content.',
    ])
  })

  it('parses filter[field][operator]=value', () => {
    const result = parsePublicFilters({ 'filter[data.price][gte]': '100' })
    expect(result.filters).toEqual([
      { field: 'data.price', operator: 'gte', value: '100' },
    ])
  })

  it('parses filter[field][in] as comma-separated list', () => {
    const result = parsePublicFilters({ 'filter[data.category][in]': 'tech,science' })
    expect(result.filters).toEqual([
      { field: 'data.category', operator: 'in', value: ['tech', 'science'] },
    ])
  })

  it('normalizes ne and nin aliases to neq and not_in', () => {
    const result = parsePublicFilters({
      'filter[data.category][ne]': 'archived',
      'filter[data.tags][nin]': 'spam,junk',
    })
    expect(result.errors).toEqual([])
    expect(result.filters).toEqual([
      { field: 'data.category', operator: 'neq', value: 'archived' },
      { field: 'data.tags', operator: 'not_in', value: ['spam', 'junk'] },
    ])
  })

  it('rejects unsupported operators', () => {
    const result = parsePublicFilters({ 'filter[data.x][nope]': 'val' })
    expect(result.filters).toEqual([])
  })

  it('limits to 10 filter conditions', () => {
    const params: Record<string, string> = {}
    for (let i = 0; i < 15; i++) {
      params[`filter[data.f${i}]`] = `v${i}`
    }
    const result = parsePublicFilters(params)
    expect(result.filters.length).toBe(10)
    expect(result.errors).toEqual(['Too many filter conditions. Max: 10'])
  })

  it('returns sort errors even when filter limit is hit', () => {
    const params: Record<string, string> = { sort: 'unknown' }
    for (let i = 0; i < 12; i++) {
      params[`filter[data.f${i}]`] = `v${i}`
    }

    const result = parsePublicFilters(params)

    expect(result.filters.length).toBe(10)
    expect(result.errors).toEqual([
      'Field "unknown" is not sortable. Allowed top-level fields: createdAt, updatedAt, slug. Use data.fieldName for custom fields.',
      'Too many filter conditions. Max: 10',
    ])
  })

  it('rejects malformed custom field paths', () => {
    const result = parsePublicFilters({
      'filter[data.]': 'empty',
      'filter[data.title.*]': 'wildcard',
      sort: '-data.',
    })
    expect(result.filters).toEqual([])
    expect(result.sort).toEqual([])
    expect(result.errors).toEqual([
      'Field "data." is not sortable. Allowed top-level fields: createdAt, updatedAt, slug. Use data.fieldName for custom fields.',
      'Field "data." is not filterable. Allowed top-level fields: slug, createdAt, updatedAt, status. Use data.fieldName for custom fields.',
      'Field "data.title.*" is not filterable. Allowed top-level fields: slug, createdAt, updatedAt, status. Use data.fieldName for custom fields.',
    ])
  })

  it('rejects empty in/not_in filter values', () => {
    const result = parsePublicFilters({
      'filter[data.category][in]': ', ,',
      'filter[status][not_in]': '',
    })
    expect(result.filters).toEqual([])
    expect(result.errors).toEqual([
      'Filter "data.category" with operator "in" must include at least one value',
    ])
  })
})

describe('hashFilterParams', () => {
  it('returns stable hash for same filters', async () => {
    const filters = [{ field: 'data.status', operator: 'eq' as const, value: 'active' }]
    const sort = [{ field: 'createdAt', order: 'desc' as const }]
    const hash1 = await hashFilterParams(filters, sort)
    const hash2 = await hashFilterParams(filters, sort)
    expect(hash1).toBe(hash2)
  })

  it('returns "none" for empty filters and no sort', async () => {
    expect(await hashFilterParams([], [])).toBe('none')
  })

  it('returns different hashes for different filters', async () => {
    const hash1 = await hashFilterParams(
      [{ field: 'data.a', operator: 'eq' as const, value: 'x' }],
      []
    )
    const hash2 = await hashFilterParams(
      [{ field: 'data.b', operator: 'eq' as const, value: 'y' }],
      []
    )
    expect(hash1).not.toBe(hash2)
  })
})

const { buildDrizzleConditions } = await import(
  `../public/query-filter?bypass=${Date.now() + 1}`
)

describe('buildDrizzleConditions', () => {
  it('builds NOT IN condition for not_in operator', () => {
    const filters = [
      { field: 'status', operator: 'not_in' as const, value: ['draft', 'archived'] },
    ]
    const conditions = buildDrizzleConditions(filters)
    expect(conditions).toHaveLength(1)
  })

  it('rejects not_in status filter from query string', () => {
    const { parsePublicFilters } = require(`../public/query-filter?bypass=${Date.now() + 2}`)
    const result = parsePublicFilters({
      'filter[status][not_in]': 'draft,archived',
    })
    expect(result.filters).toEqual([])
    expect(result.errors).toEqual(['Public status filters only support published content.'])
  })

  it('builds IS NOT NULL condition for exists=true', () => {
    const filters = [
      { field: 'data.subtitle', operator: 'exists' as const, value: 'true' },
    ]
    const conditions = buildDrizzleConditions(filters)
    expect(conditions).toHaveLength(1)
  })

  it('builds IS NULL condition for exists=false', () => {
    const filters = [
      { field: 'data.subtitle', operator: 'exists' as const, value: 'false' },
    ]
    const conditions = buildDrizzleConditions(filters)
    expect(conditions).toHaveLength(1)
  })

  it('parses exists filter from query string', () => {
    const { parsePublicFilters } = require(`../public/query-filter?bypass=${Date.now() + 3}`)
    const result = parsePublicFilters({
      'filter[data.subtitle][exists]': 'true',
    })
    expect(result.filters).toEqual([
      { field: 'data.subtitle', operator: 'exists', value: 'true' },
    ])
  })

  it('parses comma-separated multi-field sort', () => {
    const { parsePublicFilters } = require(`../public/query-filter?bypass=${Date.now() + 4}`)
    const result = parsePublicFilters({ sort: '-createdAt,slug' })
    expect(result.sort).toEqual([
      { field: 'createdAt', order: 'desc' },
      { field: 'slug', order: 'asc' },
    ])
  })

  it('builds multi-field ORDER BY clause', () => {
    const { buildSortClause } = require(`../public/query-filter?bypass=${Date.now() + 5}`)
    const sort = [
      { field: 'createdAt', order: 'desc' as const },
      { field: 'slug', order: 'asc' as const },
    ]
    const clause = buildSortClause(sort)
    expect(clause).toBeDefined()
  })

  it('hashes multi-sort for cache key', () => {
    const { hashFilterParams } = require(`../public/query-filter?bypass=${Date.now() + 6}`)
    const sort = [
      { field: 'createdAt', order: 'desc' as const },
      { field: 'slug', order: 'asc' as const },
    ]
    const hash = hashFilterParams([], sort)
    expect(hash).not.toBe('none')
  })

  it('returns validation errors for invalid filter operator', () => {
    const { parsePublicFilters } = require(`../public/query-filter?bypass=${Date.now() + 7}`)
    const result = parsePublicFilters({
      'filter[status][invalid_op]': 'draft',
    })
    expect(result.errors).toEqual([
      'Invalid operator "invalid_op" for field "status". Valid: eq, neq, gt, gte, lt, lte, contains, in, not_in, exists',
    ])
    expect(result.filters).toEqual([])
  })

  it('returns validation errors for disallowed filter field', () => {
    const { parsePublicFilters } = require(`../public/query-filter?bypass=${Date.now() + 8}`)
    const result = parsePublicFilters({
      'filter[id][eq]': 'abc',
    })
    expect(result.errors).toEqual([
      'Field "id" is not filterable. Allowed top-level fields: slug, createdAt, updatedAt, status. Use data.fieldName for custom fields.',
    ])
  })
})

describe('enforceSearchAllowlist', () => {
  it('denies expensive shapes when searchFields is null (default-deny)', () => {
    const filters = [{ field: 'data.body', operator: 'contains' as const, value: 'hello' }]
    const sort = [{ field: 'data.title', order: 'desc' as const }]
    const result = enforceSearchAllowlist(filters, sort, null)
    expect(result.filters).toEqual([])
    expect(result.sort).toEqual([])
    expect(result.errors).toEqual([
      'Filter "data.body" with operator "contains" is not searchable on this collection',
      'Field "data.title" is not sortable on this collection',
    ])
  })

  it('rejects contains on non-allowlisted data fields', () => {
    const filters = [
      { field: 'data.title', operator: 'contains' as const, value: 'hello' },
      { field: 'data.body', operator: 'contains' as const, value: 'world' },
    ]
    const result = enforceSearchAllowlist(filters, [], ['title'])
    expect(result.filters).toEqual([filters[0]])
    expect(result.errors).toEqual([
      'Filter "data.body" with operator "contains" is not searchable on this collection',
    ])
  })

  it('allows non-contains operators on non-allowlisted data fields', () => {
    const filters = [{ field: 'data.body', operator: 'eq' as const, value: 'world' }]
    const result = enforceSearchAllowlist(filters, [], ['title'])
    expect(result.errors).toEqual([])
    expect(result.filters).toEqual(filters)
  })

  it('rejects data sorts on non-allowlisted fields but keeps top-level sorts', () => {
    const sort = [
      { field: 'data.title', order: 'asc' as const },
      { field: 'data.views', order: 'desc' as const },
      { field: 'createdAt', order: 'desc' as const },
    ]
    const result = enforceSearchAllowlist([], sort, ['title'])
    expect(result.sort).toEqual([sort[0], sort[2]])
    expect(result.errors).toEqual(['Field "data.views" is not sortable on this collection'])
  })

  it('matches nested paths by root field name', () => {
    const filters = [{ field: 'data.meta.author', operator: 'contains' as const, value: 'ada' }]
    const allowed = enforceSearchAllowlist(filters, [], ['meta'])
    expect(allowed.errors).toEqual([])
    const denied = enforceSearchAllowlist(filters, [], ['title'])
    expect(denied.filters).toEqual([])
    expect(denied.errors).toHaveLength(1)
  })

  it('empty allowlist denies all contains and data sorts', () => {
    const filters = [{ field: 'data.title', operator: 'contains' as const, value: 'x' }]
    const sort = [{ field: 'data.title', order: 'asc' as const }]
    const result = enforceSearchAllowlist(filters, sort, [])
    expect(result.filters).toEqual([])
    expect(result.sort).toEqual([])
    expect(result.errors).toHaveLength(2)
  })
})

describe('parsePublicFilters bounds (ticket 6a)', () => {
  it('caps sort fields at 10 with an error', () => {
    const many = Array.from({ length: 25 }, (_, i) => `data.f${i}`).join(',')
    const r = parsePublicFilters({ sort: many })
    expect(r.sort).toHaveLength(10)
    expect(r.errors.some((e: string) => e.includes('Too many sort fields'))).toBe(true)
  })

  it('rejects over-long sort field names without echoing them', () => {
    const long = 'x'.repeat(5000)
    const r = parsePublicFilters({ sort: `data.${long}` })
    expect(r.sort).toEqual([])
    expect(r.errors.join(' ')).not.toContain(long)
  })

  it('caps filter values for every operator, not just contains', () => {
    const long = 'y'.repeat(100_000)
    expect(parsePublicFilters({ 'filter[slug]': long }).filters).toEqual([])
    expect(parsePublicFilters({ 'filter[slug][eq]': long }).filters).toEqual([])
    expect(parsePublicFilters({ 'filter[slug][gt]': long }).filters).toEqual([])
    expect(parsePublicFilters({ 'filter[slug][in]': `a,${long}` }).filters).toEqual([])
  })

  it('admin option lifts the value cap', () => {
    const long = 'y'.repeat(500)
    const r = parsePublicFilters({ 'filter[slug][eq]': long }, { valueMaxLen: null })
    expect(r.errors).toEqual([])
    expect(r.filters).toHaveLength(1)
  })
})
