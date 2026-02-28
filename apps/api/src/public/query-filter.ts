import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { entries } from '@/database/schema'

const VALID_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'not_in', 'exists'] as const
type FilterOperator = (typeof VALID_OPERATORS)[number]

const SORTABLE_FIELDS = new Set(['createdAt', 'updatedAt', 'slug'])
const FILTERABLE_TOP_LEVEL = new Set(['slug', 'createdAt', 'updatedAt', 'status'])
const MAX_FILTERS = 10

const FILTER_KEY_REGEX = /^filter\[([^\]]+)\](?:\[([^\]]+)\])?$/

export type ParsedFilter = {
  field: string
  operator: FilterOperator
  value: string | string[]
}

export type ParsedSort = {
  field: string
  order: 'asc' | 'desc'
}

export type ParsedPublicQuery = {
  filters: ParsedFilter[]
  sort?: ParsedSort
}

export function parsePublicFilters(
  query: Record<string, string | undefined>
): ParsedPublicQuery {
  const filters: ParsedFilter[] = []

  const sortParam = query.sort
  let sort: ParsedSort | undefined
  if (sortParam) {
    const isDesc = sortParam.startsWith('-')
    const field = isDesc ? sortParam.slice(1) : sortParam
    if (SORTABLE_FIELDS.has(field) || field.startsWith('data.')) {
      sort = { field, order: isDesc ? 'desc' : 'asc' }
    }
  }

  for (const [key, rawValue] of Object.entries(query)) {
    if (filters.length >= MAX_FILTERS) break
    if (!rawValue) continue

    const match = FILTER_KEY_REGEX.exec(key)
    if (!match) continue

    const field = match[1]!
    const operatorStr = match[2] ?? 'eq'

    if (!isValidOperator(operatorStr)) continue
    if (!isAllowedFilterField(field)) continue

    const value =
      operatorStr === 'in' || operatorStr === 'not_in'
        ? rawValue.split(',').map((v) => v.trim())
        : rawValue

    filters.push({ field, operator: operatorStr, value })
  }

  return { filters, sort }
}

export function hashFilterParams(
  filters: ParsedFilter[],
  sort: ParsedSort | undefined
): string {
  if (filters.length === 0 && !sort) return 'none'

  const canonical = JSON.stringify({ f: filters, s: sort })
  let hash = 0
  for (let i = 0; i < canonical.length; i++) {
    const char = canonical.charCodeAt(i)
    hash = ((hash << 5) - hash + char) | 0
  }
  return `q${Math.abs(hash).toString(36)}`
}

const TOP_LEVEL_COLUMNS: Record<string, typeof entries.slug> = {
  slug: entries.slug,
  createdAt: entries.createdAt,
  updatedAt: entries.updatedAt,
  status: entries.status,
}

export function buildDrizzleConditions(filters: ParsedFilter[]): SQL[] {
  const conditions: SQL[] = []

  for (const filter of filters) {
    const condition = buildSingleCondition(filter)
    if (condition) conditions.push(condition)
  }

  return conditions
}

export function buildSortClause(sort: ParsedSort | undefined): SQL | undefined {
  if (!sort) return undefined

  if (sort.field.startsWith('data.')) {
    const jsonPath = `$.${sort.field.slice(5)}`
    const extract = sql`json_extract(${entries.data}, ${jsonPath})`
    return sort.order === 'desc' ? sql`${extract} DESC` : sql`${extract} ASC`
  }

  const column = TOP_LEVEL_COLUMNS[sort.field]
  if (!column) return undefined
  return sort.order === 'desc' ? sql`${column} DESC` : sql`${column} ASC`
}

function buildSingleCondition(filter: ParsedFilter): SQL | null {
  const { field, operator, value } = filter

  if (field.startsWith('data.')) {
    const jsonPath = `$.${field.slice(5)}`
    const extract = sql`json_extract(${entries.data}, ${jsonPath})`
    return applyOperator(extract, operator, value)
  }

  const column = TOP_LEVEL_COLUMNS[field]
  if (!column) return null
  return applyOperator(column, operator, value)
}

function applyOperator(
  column: SQL | typeof entries.slug,
  operator: FilterOperator,
  value: string | string[]
): SQL | null {
  const v = Array.isArray(value) ? value : value
  switch (operator) {
    case 'eq':
      return sql`${column} = ${v as string}`
    case 'neq':
      return sql`${column} != ${v as string}`
    case 'gt':
      return sql`${column} > ${v as string}`
    case 'gte':
      return sql`${column} >= ${v as string}`
    case 'lt':
      return sql`${column} < ${v as string}`
    case 'lte':
      return sql`${column} <= ${v as string}`
    case 'contains':
      return sql`${column} LIKE ${'%' + (v as string) + '%'}`
    case 'in': {
      if (!Array.isArray(value) || value.length === 0) return null
      const placeholders = value.map((val) => sql`${val}`)
      return sql`${column} IN (${sql.join(placeholders, sql`, `)})`
    }
    case 'not_in': {
      if (!Array.isArray(value) || value.length === 0) return null
      const placeholders = value.map((val) => sql`${val}`)
      return sql`${column} NOT IN (${sql.join(placeholders, sql`, `)})`
    }
    case 'exists': {
      const isExists = (value as string) === 'true'
      return isExists ? sql`${column} IS NOT NULL` : sql`${column} IS NULL`
    }
    default:
      return null
  }
}

function isValidOperator(op: string): op is FilterOperator {
  return (VALID_OPERATORS as readonly string[]).includes(op)
}

function isAllowedFilterField(field: string): boolean {
  if (field.startsWith('data.')) return true
  return FILTERABLE_TOP_LEVEL.has(field)
}
