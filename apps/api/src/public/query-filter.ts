import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { entries } from '@/database/schema'

const VALID_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'not_in', 'exists'] as const
type FilterOperator = (typeof VALID_OPERATORS)[number]

const SORTABLE_FIELDS = new Set(['createdAt', 'updatedAt', 'slug'])
const FILTERABLE_TOP_LEVEL = new Set(['slug', 'createdAt', 'updatedAt', 'status'])
export const MAX_FILTERS = 10

const FILTER_KEY_REGEX = /^filter\[([^\]]+)\](?:\[([^\]]+)\])?$/
const DATA_FIELD_REGEX = /^data\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/
// Perf guard: LIKE '%...%' scans are expensive — cap value length and IN list size.
// These caps also bound what a caller can push into a snapshot cache key, so they
// apply to every operator (see parsePublicFilters) — not just `contains`.
export const MAX_VALUE_LEN = 100
export const MAX_IN_VALUES = 50
/**
 * A `?sort=` term is not a filter, so nothing in the MAX_FILTERS/MAX_IN_VALUES set
 * bounded it: a caller could ask for 10,000 ORDER BY terms, each `data.*` one
 * forcing a temp-btree scan over the JSON blob, all inside one D1 statement.
 * DATA_FIELD_REGEX constrains the *shape* of a path, never its length, so an
 * arbitrarily long single field name passed too — and `public.service.ts:608`
 * echoes rejected field names back in the 400 body, which makes an unbounded name
 * a response-amplification vector as well as a query-cost one.
 */
export const MAX_SORT_FIELDS = 10
// 64 bits of the digest: wide enough that minting a colliding key is a
// preimage search, short enough to stay a cheap key segment.
const FILTER_HASH_HEX_LEN = 16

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
  sort: ParsedSort[]
  errors: string[]
}

export type PublicValueCapOptions = {
  /**
   * Per-value length ceiling. Defaults to MAX_VALUE_LEN, which exists because
   * public filter values are hashed into snapshot cache keys: an unbounded value is
   * a cache key the caller invents. `null` lifts the ceiling AND the matching
   * `contains` needle truncation, and is only correct on a surface whose reads never
   * reach that cache (the admin entry list), where the cap has no threat behind it.
   * MAX_FILTERS / MAX_IN_VALUES stay regardless: they bound statement size.
   */
  valueMaxLen?: number | null
}

function resolveValueMaxLen(options: PublicValueCapOptions): number | null {
  return options.valueMaxLen === undefined ? MAX_VALUE_LEN : options.valueMaxLen
}

export function parsePublicFilters(
  query: Record<string, string | undefined>,
  options: PublicValueCapOptions = {}
): ParsedPublicQuery {
  const valueMaxLen = resolveValueMaxLen(options)
  const filters: ParsedFilter[] = []
  const errors: string[] = []

  const sortParam = query.sort
  const sort: ParsedSort[] = []
  if (sortParam) {
    const sortFields = sortParam.split(',').map((s) => s.trim())
    // Examined-term cap (W5-03 P3): the loop previously broke only after 10
    // VALID sorts, so thousands of invalid terms accumulated thousands of
    // errors (joined into the 400 body). Bound examined terms and report
    // once.
    const MAX_SORT_TERMS_EXAMINED = 50
    let sortTermsExamined = 0
    for (const sortField of sortFields) {
      if (!sortField) continue
      if (++sortTermsExamined > MAX_SORT_TERMS_EXAMINED) {
        errors.push(`Too many sort terms. Max: ${MAX_SORT_TERMS_EXAMINED} examined`)
        break
      }
      if (sort.length >= MAX_SORT_FIELDS) {
        errors.push(`Too many sort fields. Max: ${MAX_SORT_FIELDS}`)
        break
      }
      const isDesc = sortField.startsWith('-')
      const field = isDesc ? sortField.slice(1) : sortField
      // Length gate runs BEFORE the allowlist branch below: the "not sortable"
      // message quotes the field, so an over-long name must never reach it.
      if (field.length > MAX_VALUE_LEN) {
        errors.push(`Sort field is too long. Max: ${MAX_VALUE_LEN} characters`)
        continue
      }
      // Note: data.* sorts force temp-btree scans (kept allowed for compat;
      // callers should prefer indexed top-level sorts). No error here.
      if (isAllowedSortField(field)) {
        sort.push({ field, order: isDesc ? 'desc' : 'asc' })
      } else {
        errors.push(
          `Field "${field}" is not sortable. Allowed top-level fields: ${[...SORTABLE_FIELDS].join(', ')}. Use data.fieldName for custom fields.`
        )
      }
    }
  }

  for (const [key, rawValue] of Object.entries(query)) {
    if (!rawValue) continue

    const match = FILTER_KEY_REGEX.exec(key)
    if (!match) continue

    if (filters.length >= MAX_FILTERS) {
      errors.push(`Too many filter conditions. Max: ${MAX_FILTERS}`)
      break
    }

    const field = match[1]!
    const operatorStr = match[2] ?? 'eq'

    // Field-name length gate BEFORE any error message quotes the field
    // (response amplification via a multi-KB field name, W5-03 P3).
    if (field.length > MAX_VALUE_LEN) {
      errors.push(`Filter field exceeds max length ${MAX_VALUE_LEN} characters`)
      continue
    }

    if (!isValidOperator(operatorStr)) {
      errors.push(
        `Invalid operator "${operatorStr}" for field "${field}". Valid: ${VALID_OPERATORS.join(', ')}`
      )
      continue
    }
    if (!isAllowedFilterField(field)) {
      errors.push(
        `Field "${field}" is not filterable. Allowed top-level fields: ${[...FILTERABLE_TOP_LEVEL].join(', ')}. Use data.fieldName for custom fields.`
      )
      continue
    }
    // Note: data.* JSON extracts cannot use indexes; abuse is bounded by
    // MAX_VALUE_LEN / MAX_IN_VALUES / MAX_FILTERS. Expensive shapes
    // (contains LIKE scans, JSON sorts) are additionally gated per collection
    // via enforceSearchAllowlist (see below) on the public read path.

    const value =
      operatorStr === 'in' || operatorStr === 'not_in'
        ? rawValue
            .split(',')
            .map((v) => v.trim())
            .filter((v) => v.length > 0)
        : rawValue

    if ((operatorStr === 'in' || operatorStr === 'not_in') && value.length === 0) {
      errors.push(`Filter "${field}" with operator "${operatorStr}" must include at least one value`)
      continue
    }
    // Cap IN lists to avoid oversized SQL.
    if ((operatorStr === 'in' || operatorStr === 'not_in') && (value as string[]).length > MAX_IN_VALUES) {
      errors.push(`Filter "${field}" accepts at most ${MAX_IN_VALUES} values`)
      continue
    }
    // Cap every operator's value length, not just `contains`: these strings
    // reach both the SQL bind and the canonical JSON that is hashed into the
    // snapshot cache key, so an unbounded `eq`/`in` value is a key the caller
    // invents. Over-long values are rejected (the caller sees a 400), matching
    // the guidance already given for `contains`.
    if (
      valueMaxLen !== null &&
      typeof value === 'string' &&
      value.length > valueMaxLen
    ) {
      errors.push(
        operatorStr === 'contains'
          ? `Filter "${field}" with operator "contains" exceeds max length ${valueMaxLen}; use "eq" or a shorter value`
          : `Filter "${field}" with operator "${operatorStr}" exceeds max length ${valueMaxLen}`
      )
      continue
    }
    if (
      valueMaxLen !== null &&
      Array.isArray(value) &&
      value.some((v) => v.length > valueMaxLen)
    ) {
      errors.push(`Filter "${field}" values exceed max length ${valueMaxLen}`)
      continue
    }
    if (field === 'status' && !isPublishedStatusFilter(operatorStr, value)) {
      errors.push('Public status filters only support published content.')
      continue
    }

    filters.push({ field, operator: operatorStr, value })
  }

  return { filters, sort, errors }
}

export type EnforcedPublicQuery = {
  filters: ParsedFilter[]
  sort: ParsedSort[]
  errors: string[]
}

/** Top-level segment of a `data.a.b.c` path (the declared field name). */
function dataRootField(field: string): string {
  return field.slice(5).split('.')[0] ?? ''
}

/**
 * Enforce a collection's `searchFields` allowlist on the expensive query
 * shapes: `contains` (LIKE `%…%` full scan) and `data.*` sorts (temp-btree
 * scans over json_extract).
 *
 * - `searchFields == null` (never configured): treated as an empty
 *   allowlist (expensive shapes denied — default-deny).
 * - Otherwise only allowlisted root fields may use `contains` or be sorted.
 *   Rejected filters/sorts are dropped and reported in `errors`.
 * - All other operators on `data.*` (eq, in, …) stay allowed; abuse is still
 *   bounded by MAX_VALUE_LEN / MAX_IN_VALUES / MAX_FILTERS.
 */
export function enforceSearchAllowlist(
  filters: ParsedFilter[],
  sort: ParsedSort[],
  searchFields: string[] | null | undefined
): EnforcedPublicQuery {
  // Null (never configured) denies the expensive shapes: an unconfigured
  // collection still gets eq/in/etc. on data.* but no LIKE scans or JSON
  // sorts. This gate runs only on the anonymous public path (admin surfaces
  // build conditions directly), so default-deny here cannot lock editors out.
  const allowed = new Set(searchFields ?? [])
  const errors: string[] = []
  const keptFilters = filters.filter((filter) => {
    if (filter.field.startsWith('data.') && filter.operator === 'contains') {
      if (!allowed.has(dataRootField(filter.field))) {
        errors.push(
          `Filter "${filter.field}" with operator "contains" is not searchable on this collection`
        )
        return false
      }
    }
    return true
  })
  const keptSort = sort.filter((s) => {
    if (s.field.startsWith('data.') && !allowed.has(dataRootField(s.field))) {
      errors.push(`Field "${s.field}" is not sortable on this collection`)
      return false
    }
    return true
  })
  return { filters: keptFilters, sort: keptSort, errors }
}

/**
 * Truncated SHA-256 hex prefix over a canonical string. Same encoding as
 * `sha256Hex` (src/ai/preview-receipt.service.ts) — kept local so this module
 * stays free of service imports on the public read hot path.
 */
const utf8Encoder = new TextEncoder()

async function sha256HexPrefix(input: string, length: number): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8Encoder.encode(input))
  const bytes = new Uint8Array(digest)
  // Hex-encode only the bytes the prefix needs (8 for a 16-char prefix).
  const needed = Math.ceil(length / 2)
  let hex = ''
  for (let i = 0; i < needed; i++) {
    const byte = bytes[i]
    if (byte === undefined) break
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex.slice(0, length)
}

/** Codepoint compare: locale-aware sorting is not stable across runtimes. */
function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeFilter(filter: ParsedFilter): ParsedFilter {
  return Array.isArray(filter.value)
    ? {
        field: filter.field,
        operator: filter.operator,
        value: [...new Set(filter.value)].sort(compareCodepoints),
      }
    : { field: filter.field, operator: filter.operator, value: filter.value }
}

/**
 * Canonical form of a filter set. Conditions are AND-ed, so their order is not
 * semantic and an `IN (...)` list is a set: sorting and de-duplicating them
 * collapses differently-spelled equivalents onto one key. Sorts are NOT
 * reordered — `ORDER BY a, b` and `ORDER BY b, a` are different result sets and
 * must never share a snapshot.
 */
function canonicalFilterParams(filters: ParsedFilter[], sort: ParsedSort[]): string {
  const uniqueFilters = new Map<string, ParsedFilter>()
  for (const filter of filters) {
    const normalized = normalizeFilter(filter)
    const key = JSON.stringify(normalized)
    if (!uniqueFilters.has(key)) uniqueFilters.set(key, normalized)
  }
  // Decorate-sort-undecorate: the Map key already IS the canonical string,
  // so sorting pairs by it avoids re-stringifying per comparison.
  const decoratedFilters = [...uniqueFilters.entries()].map(([key, value]) => ({ key, value }))
  decoratedFilters.sort((a, b) => compareCodepoints(a.key, b.key))
  const normalizedFilters = decoratedFilters.map((entry) => entry.value)

  const seenSorts = new Set<string>()
  const normalizedSorts: ParsedSort[] = []
  for (const entry of sort) {
    const normalized = { field: entry.field, order: entry.order }
    const key = JSON.stringify(normalized)
    if (seenSorts.has(key)) continue
    seenSorts.add(key)
    normalizedSorts.push(normalized)
  }

  return JSON.stringify({ f: normalizedFilters, s: normalizedSorts })
}

/**
 * Cache-key suffix for a filter/sort set. Must not be reversible or collidable:
 * a caller who can predict (or match) the suffix can address another request's
 * cached snapshot, so this is a digest of canonical JSON rather than the
 * invertible 31-multiplier string fold it replaced.
 */
export async function hashFilterParams(
  filters: ParsedFilter[],
  sort: ParsedSort[]
): Promise<string> {
  if (filters.length === 0 && sort.length === 0) return 'none'
  return `q${await sha256HexPrefix(canonicalFilterParams(filters, sort), FILTER_HASH_HEX_LEN)}`
}

const TOP_LEVEL_COLUMNS: Record<string, typeof entries.slug | typeof entries.createdAt | typeof entries.updatedAt | typeof entries.status> = {
  slug: entries.slug,
  createdAt: entries.createdAt,
  updatedAt: entries.updatedAt,
  status: entries.status,
}

export function buildDrizzleConditions(
  filters: ParsedFilter[],
  options: PublicValueCapOptions = {}
): SQL[] {
  const valueMaxLen = resolveValueMaxLen(options)
  const conditions: SQL[] = []

  for (const filter of filters) {
    const condition = buildSingleCondition(filter, valueMaxLen)
    if (condition) conditions.push(condition)
  }

  return conditions
}

export function buildSortClause(sort: ParsedSort[]): SQL | undefined {
  if (sort.length === 0) return undefined

  const clauses: SQL[] = []
  for (const s of sort) {
    if (s.field.startsWith('data.')) {
      const jsonPath = `$.${s.field.slice(5)}`
      const extract = sql`json_extract(${entries.data}, ${jsonPath})`
      clauses.push(s.order === 'desc' ? sql`${extract} DESC` : sql`${extract} ASC`)
    } else {
      const column = TOP_LEVEL_COLUMNS[s.field]
      if (column) {
        clauses.push(s.order === 'desc' ? sql`${column} DESC` : sql`${column} ASC`)
      }
    }
  }

  if (clauses.length === 0) return undefined
  return sql.join(clauses, sql`, `)
}

function buildSingleCondition(filter: ParsedFilter, valueMaxLen: number | null): SQL | null {
  const { field, operator, value } = filter

  if (field.startsWith('data.')) {
    const jsonPath = `$.${field.slice(5)}`
    const extract = sql`json_extract(${entries.data}, ${jsonPath})`
    return applyOperator(extract, operator, value, valueMaxLen)
  }

  const column = TOP_LEVEL_COLUMNS[field]
  if (!column) return null
  return applyOperator(sql`${column}`, operator, value, valueMaxLen)
}

function applyOperator(
  column: SQL,
  operator: FilterOperator,
  value: string | string[],
  valueMaxLen: number | null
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
    case 'contains': {
      // Truncation must track the cap the parse used: leaving it pinned to
      // MAX_VALUE_LEN while the parse was given a different (or no) ceiling would
      // silently search for a substring nobody asked for.
      const needle = valueMaxLen === null ? String(v) : String(v).slice(0, valueMaxLen)
      // Literal substring semantics: `%`/`_`/`\` in the needle are escaped so
      // they cannot act as wildcards (the assets search path already does this
      // via likeLiteral + ESCAPE).
      const escaped = needle.replace(/[\\%_]/g, (char) => `\${char}`)
      return sql`${column} LIKE ${'%' + escaped + '%'} ESCAPE ${'\\'}`
    }
    case 'in': {
      if (!Array.isArray(value) || value.length === 0) return null
      if (value.length > MAX_IN_VALUES) {
        throw new Error(
          `buildDrizzleConditions received ${value.length} IN values over the ${MAX_IN_VALUES} cap; filters must pass through parsePublicFilters`
        )
      }
      const placeholders = value.map((val) => sql`${val}`)
      return sql`${column} IN (${sql.join(placeholders, sql`, `)})`
    }
    case 'not_in': {
      if (!Array.isArray(value) || value.length === 0) return null
      if (value.length > MAX_IN_VALUES) {
        throw new Error(
          `buildDrizzleConditions received ${value.length} NOT IN values over the ${MAX_IN_VALUES} cap; filters must pass through parsePublicFilters`
        )
      }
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
  if (field.startsWith('data.')) return DATA_FIELD_REGEX.test(field)
  return FILTERABLE_TOP_LEVEL.has(field)
}

function isAllowedSortField(field: string): boolean {
  if (field.startsWith('data.')) return DATA_FIELD_REGEX.test(field)
  return SORTABLE_FIELDS.has(field)
}

function isPublishedStatusFilter(
  operator: FilterOperator,
  value: string | string[]
): boolean {
  if (operator === 'eq') return value === 'published'
  if (operator === 'in') return Array.isArray(value) && value.length === 1 && value[0] === 'published'
  return false
}
