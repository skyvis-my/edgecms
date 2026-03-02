# SonicJS-Inspired Improvements — Phase 2

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Apply three high-value improvements to EdgeCMS inspired by SonicJS patterns — LRU memory cache with size cap, per-namespace cache TTLs, and a structured query filter API for public endpoints.

**Architecture:** These are three independent features. Task 1 (LRU cache) and Task 2 (namespace TTLs) modify the cache layer only. Task 3 (query filters) adds a new module and modifies the public API. No schema migrations required. No new dependencies.

**Tech Stack:** ElysiaJS, Cloudflare Workers KV, Drizzle ORM, D1 (SQLite), Bun test

---

### Task 1: LRU Memory Cache with Size Cap

**Files:**
- Create: `apps/api/src/cache/memory-cache.ts`
- Create: `apps/api/src/cache/memory-cache.test.ts`
- Modify: `apps/api/src/cache/kv.service.ts:5-31`

**Context:** The current in-memory snapshot cache (`kv.service.ts:6`) is a plain `Map` with no size limit. On long-running Worker isolates with many collections/locales, this grows unboundedly. SonicJS caps theirs at 50MB with LRU eviction. We'll add a size-capped LRU cache class.

**Step 1: Write the failing test**

Create `apps/api/src/cache/memory-cache.test.ts`:

```typescript
import { afterEach, describe, expect, it, vi } from 'bun:test'

const { LRUMemoryCache } = await import(`../cache/memory-cache?bypass=${Date.now()}`)

describe('LRUMemoryCache', () => {
  describe('basic get/set', () => {
    it('returns null for missing key', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 1024 })
      expect(cache.get('missing')).toBeNull()
    })

    it('stores and retrieves a value', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 1024 })
      cache.set('key1', { title: 'Hello' }, 60)
      expect(cache.get('key1')).toEqual({ title: 'Hello' })
    })

    it('returns cloned values (not references)', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 1024 })
      const original = { items: [1, 2, 3] }
      cache.set('key1', original, 60)
      const retrieved = cache.get('key1') as { items: number[] }
      retrieved.items.push(4)
      expect(cache.get('key1')).toEqual({ items: [1, 2, 3] })
    })
  })

  describe('TTL expiration', () => {
    it('returns null for expired entries', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 1024 })
      cache.set('key1', 'value', 1)
      vi.useFakeTimers()
      vi.advanceTimersByTime(2000)
      expect(cache.get('key1')).toBeNull()
      vi.useRealTimers()
    })
  })

  describe('LRU eviction', () => {
    it('evicts oldest entry when size limit exceeded', () => {
      // Small cache: ~200 bytes
      const cache = new LRUMemoryCache({ maxSizeBytes: 200 })
      cache.set('first', { data: 'aaa' }, 300)
      cache.set('second', { data: 'bbb' }, 300)
      // Third entry should evict 'first' (oldest)
      cache.set('third', { data: 'ccc' }, 300)
      expect(cache.get('first')).toBeNull()
      expect(cache.get('second')).not.toBeNull()
      expect(cache.get('third')).not.toBeNull()
    })

    it('promotes accessed entry in LRU order', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 200 })
      cache.set('a', { x: 1 }, 300)
      cache.set('b', { x: 2 }, 300)
      // Access 'a' to make it recently used
      cache.get('a')
      // New entry should evict 'b' (least recently used)
      cache.set('c', { x: 3 }, 300)
      expect(cache.get('a')).not.toBeNull()
      expect(cache.get('b')).toBeNull()
      expect(cache.get('c')).not.toBeNull()
    })
  })

  describe('stats', () => {
    it('reports size and entry count', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 10000 })
      cache.set('key1', { data: 'value1' }, 60)
      cache.set('key2', { data: 'value2' }, 60)
      const stats = cache.stats()
      expect(stats.entryCount).toBe(2)
      expect(stats.sizeBytes).toBeGreaterThan(0)
      expect(stats.maxSizeBytes).toBe(10000)
    })
  })

  describe('clear', () => {
    it('removes all entries', () => {
      const cache = new LRUMemoryCache({ maxSizeBytes: 1024 })
      cache.set('a', 1, 60)
      cache.set('b', 2, 60)
      cache.clear()
      expect(cache.get('a')).toBeNull()
      expect(cache.get('b')).toBeNull()
      expect(cache.stats().entryCount).toBe(0)
    })
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun test src/cache/memory-cache.test.ts`
Expected: FAIL — module `../cache/memory-cache` not found

**Step 3: Implement LRUMemoryCache**

Create `apps/api/src/cache/memory-cache.ts`:

```typescript
type CacheEntry = {
  value: unknown
  sizeBytes: number
  expiresAtMs: number
  lastAccessedMs: number
}

type MemoryCacheStats = {
  entryCount: number
  sizeBytes: number
  maxSizeBytes: number
}

function cloneValue<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value)) as T
  }
}

function estimateSizeBytes(value: unknown): number {
  return JSON.stringify(value).length * 2
}

export class LRUMemoryCache {
  private readonly entries = new Map<string, CacheEntry>()
  private currentSizeBytes = 0
  private readonly maxSizeBytes: number

  constructor(opts: { maxSizeBytes: number }) {
    this.maxSizeBytes = opts.maxSizeBytes
  }

  get(key: string): unknown | null {
    const entry = this.entries.get(key)
    if (!entry) return null

    if (entry.expiresAtMs <= Date.now()) {
      this.delete(key)
      return null
    }

    entry.lastAccessedMs = Date.now()
    return cloneValue(entry.value)
  }

  set(key: string, value: unknown, ttlSeconds: number): void {
    this.delete(key)

    const cloned = cloneValue(value)
    const sizeBytes = estimateSizeBytes(cloned)

    this.evictUntilFits(sizeBytes)

    this.entries.set(key, {
      value: cloned,
      sizeBytes,
      expiresAtMs: Date.now() + Math.max(1, ttlSeconds) * 1000,
      lastAccessedMs: Date.now(),
    })
    this.currentSizeBytes += sizeBytes
  }

  delete(key: string): void {
    const entry = this.entries.get(key)
    if (entry) {
      this.currentSizeBytes -= entry.sizeBytes
      this.entries.delete(key)
    }
  }

  clear(): void {
    this.entries.clear()
    this.currentSizeBytes = 0
  }

  stats(): MemoryCacheStats {
    return {
      entryCount: this.entries.size,
      sizeBytes: this.currentSizeBytes,
      maxSizeBytes: this.maxSizeBytes,
    }
  }

  private evictUntilFits(incomingBytes: number): void {
    while (
      this.currentSizeBytes + incomingBytes > this.maxSizeBytes &&
      this.entries.size > 0
    ) {
      this.evictLeastRecentlyUsed()
    }
  }

  private evictLeastRecentlyUsed(): void {
    let oldestKey: string | null = null
    let oldestAccess = Number.POSITIVE_INFINITY

    for (const [key, entry] of this.entries) {
      if (entry.lastAccessedMs < oldestAccess) {
        oldestAccess = entry.lastAccessedMs
        oldestKey = key
      }
    }

    if (oldestKey) {
      this.delete(oldestKey)
    }
  }
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun test src/cache/memory-cache.test.ts`
Expected: PASS

**Step 5: Replace plain Map in kv.service.ts**

In `apps/api/src/cache/kv.service.ts`:

Replace lines 1-31 (the old memory cache implementation):

```typescript
import type { CacheMetadataTracker } from '@/cache/cache-metadata'
import { LRUMemoryCache } from '@/cache/memory-cache'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

const DEFAULT_MEMORY_SNAPSHOT_TTL_SECONDS = 30
const MEMORY_CACHE_MAX_BYTES = 25 * 1024 * 1024 // 25 MB

const memorySnapshotCache = new LRUMemoryCache({ maxSizeBytes: MEMORY_CACHE_MAX_BYTES })
```

Replace the `writeMemorySnapshot` function:

```typescript
function writeMemorySnapshot(key: string, value: unknown, ttlSeconds: number): void {
  memorySnapshotCache.set(key, value, ttlSeconds)
}
```

Replace the `readMemorySnapshot` function:

```typescript
function readMemorySnapshot(key: string): unknown | null {
  return memorySnapshotCache.get(key)
}
```

Update `__resetInMemorySnapshotCacheForTests` (line 56-58):

```typescript
  __resetInMemorySnapshotCacheForTests() {
    memorySnapshotCache.clear()
  },
```

Remove the `cloneCacheValue` helper (lines 8-14) — the LRUMemoryCache handles cloning internally.

**Step 6: Run existing kv.service tests**

Run: `cd apps/api && bun test src/tests/cache/`
Expected: PASS

**Step 7: Commit**

```bash
git add apps/api/src/cache/memory-cache.ts apps/api/src/cache/memory-cache.test.ts \
  apps/api/src/cache/kv.service.ts
git commit -m "perf: replace unbounded Map with LRU memory cache (25MB cap)"
```

---

### Task 2: Per-Namespace Cache TTLs

**Files:**
- Create: `apps/api/src/cache/cache-config.ts`
- Create: `apps/api/src/cache/cache-config.test.ts`
- Modify: `apps/api/src/cache/kv.service.ts:7` (TTL constant)
- Modify: `apps/api/src/tenants/cors-cache.ts:1` (TTL constant)

**Context:** EdgeCMS uses a flat 30s TTL for all in-memory cache entries and a flat 5min TTL for CORS cache. Different data types have different freshness requirements — collection schemas rarely change (long TTL), API responses change frequently (short TTL). SonicJS uses per-namespace TTLs (config: 2hr, content: 1hr, session: 30min, API: 5min).

**Step 1: Write the failing test**

Create `apps/api/src/cache/cache-config.test.ts`:

```typescript
import { describe, expect, it } from 'bun:test'

const { getMemoryTTL, CACHE_NAMESPACE } = await import(
  `../cache/cache-config?bypass=${Date.now()}`
)

describe('cache-config', () => {
  describe('getMemoryTTL', () => {
    it('returns 120s for collection namespace', () => {
      expect(getMemoryTTL(CACHE_NAMESPACE.COLLECTION)).toBe(120)
    })

    it('returns 30s for content namespace', () => {
      expect(getMemoryTTL(CACHE_NAMESPACE.CONTENT)).toBe(30)
    })

    it('returns 300s for cors namespace', () => {
      expect(getMemoryTTL(CACHE_NAMESPACE.CORS)).toBe(300)
    })

    it('returns 30s for unknown namespace', () => {
      expect(getMemoryTTL('unknown' as never)).toBe(30)
    })
  })

  describe('CACHE_NAMESPACE', () => {
    it('has all expected namespaces', () => {
      expect(CACHE_NAMESPACE.CONTENT).toBe('content')
      expect(CACHE_NAMESPACE.COLLECTION).toBe('collection')
      expect(CACHE_NAMESPACE.CORS).toBe('cors')
      expect(CACHE_NAMESPACE.API).toBe('api')
    })
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun test src/cache/cache-config.test.ts`
Expected: FAIL — module not found

**Step 3: Implement cache config**

Create `apps/api/src/cache/cache-config.ts`:

```typescript
export const CACHE_NAMESPACE = {
  CONTENT: 'content',
  COLLECTION: 'collection',
  CORS: 'cors',
  API: 'api',
} as const

export type CacheNamespace = (typeof CACHE_NAMESPACE)[keyof typeof CACHE_NAMESPACE]

const MEMORY_TTL_SECONDS: Record<CacheNamespace, number> = {
  content: 30,
  collection: 120,
  cors: 300,
  api: 10,
}

const DEFAULT_MEMORY_TTL_SECONDS = 30

export function getMemoryTTL(namespace: CacheNamespace): number {
  return MEMORY_TTL_SECONDS[namespace] ?? DEFAULT_MEMORY_TTL_SECONDS
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun test src/cache/cache-config.test.ts`
Expected: PASS

**Step 5: Use namespace TTLs in kv.service.ts**

In `apps/api/src/cache/kv.service.ts`, add import:

```typescript
import { CACHE_NAMESPACE, getMemoryTTL } from '@/cache/cache-config'
```

Remove the `DEFAULT_MEMORY_SNAPSHOT_TTL_SECONDS` constant (line 7).

Update `getSnapshot` (line 158) — replace `DEFAULT_MEMORY_SNAPSHOT_TTL_SECONDS` with `getMemoryTTL(CACHE_NAMESPACE.CONTENT)`:

```typescript
writeMemorySnapshot(key, parsed, getMemoryTTL(CACHE_NAMESPACE.CONTENT))
```

Update `putSnapshot` (line 186) — same replacement:

```typescript
memorySnapshotCache.set(key, data, getMemoryTTL(CACHE_NAMESPACE.CONTENT))
```

**Step 6: Use namespace TTL in cors-cache.ts**

In `apps/api/src/tenants/cors-cache.ts`, replace the hardcoded `CORS_CACHE_TTL_MS`:

```typescript
import { CACHE_NAMESPACE, getMemoryTTL } from '@/cache/cache-config'

function getCorsCacheTTLMs(): number {
  return getMemoryTTL(CACHE_NAMESPACE.CORS) * 1000
}
```

Update `getCachedCorsOrigin` to use `getCorsCacheTTLMs()` instead of `CORS_CACHE_TTL_MS`:

```typescript
corsCache.set(tenantSlug, {
  value,
  expiresAtMs: Date.now() + getCorsCacheTTLMs(),
})
```

Remove the old `CORS_CACHE_TTL_MS` constant.

**Step 7: Run existing tests**

Run: `cd apps/api && bun test src/tests/cache/ src/tests/tenants/`
Expected: PASS (update mock timestamps in cors-cache tests if needed)

**Step 8: Commit**

```bash
git add apps/api/src/cache/cache-config.ts apps/api/src/cache/cache-config.test.ts \
  apps/api/src/cache/kv.service.ts apps/api/src/tenants/cors-cache.ts
git commit -m "perf: add per-namespace cache TTLs (content: 30s, collection: 120s, cors: 300s)"
```

---

### Task 3: Structured Query Filter API for Public Endpoints

**Files:**
- Create: `apps/api/src/public/query-filter.ts`
- Create: `apps/api/src/public/query-filter.test.ts`
- Modify: `apps/api/src/public/public.controller.ts:99-163` (list endpoint)
- Modify: `apps/api/src/public/public.service.ts:105-163` (getCollectionList)
- Modify: `apps/api/src/entries/entries.repository.ts:101-127` (findVisibleByCollection)
- Modify: `apps/api/src/cache/snapshot.service.ts` (generateListSnapshot signature)

**Context:** The public list endpoint currently supports only `page`, `perPage`, and `locale`. SonicJS exposes a `QueryFilterBuilder` with operators like `equals`, `contains`, `in`, `greater_than`, and JSON field access via dot notation to `json_extract()`. This is the biggest API usability gap — consumers need to filter entries by field values, sort by custom fields, and search content.

**Step 1: Write the failing test for query filter parser**

Create `apps/api/src/public/query-filter.test.ts`:

```typescript
import { describe, expect, it } from 'bun:test'

const { parsePublicFilters, hashFilterParams } = await import(
  `../public/query-filter?bypass=${Date.now()}`
)

describe('parsePublicFilters', () => {
  it('returns empty filters when no query params', () => {
    const result = parsePublicFilters({})
    expect(result.sort).toBeUndefined()
    expect(result.filters).toEqual([])
  })

  it('parses sort parameter', () => {
    const result = parsePublicFilters({ sort: 'createdAt' })
    expect(result.sort).toEqual({ field: 'createdAt', order: 'asc' })
  })

  it('parses sort with desc prefix', () => {
    const result = parsePublicFilters({ sort: '-updatedAt' })
    expect(result.sort).toEqual({ field: 'updatedAt', order: 'desc' })
  })

  it('rejects sort on disallowed fields', () => {
    const result = parsePublicFilters({ sort: 'id' })
    expect(result.sort).toBeUndefined()
  })

  it('parses filter[field]=value as equals', () => {
    const result = parsePublicFilters({ 'filter[status]': 'active' })
    expect(result.filters).toEqual([
      { field: 'status', operator: 'eq', value: 'active' },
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
  })
})

describe('hashFilterParams', () => {
  it('returns stable hash for same filters', () => {
    const filters = [{ field: 'data.status', operator: 'eq' as const, value: 'active' }]
    const sort = { field: 'createdAt', order: 'desc' as const }
    const hash1 = hashFilterParams(filters, sort)
    const hash2 = hashFilterParams(filters, sort)
    expect(hash1).toBe(hash2)
  })

  it('returns "none" for empty filters and no sort', () => {
    expect(hashFilterParams([], undefined)).toBe('none')
  })

  it('returns different hashes for different filters', () => {
    const hash1 = hashFilterParams(
      [{ field: 'data.a', operator: 'eq' as const, value: 'x' }],
      undefined
    )
    const hash2 = hashFilterParams(
      [{ field: 'data.b', operator: 'eq' as const, value: 'y' }],
      undefined
    )
    expect(hash1).not.toBe(hash2)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun test src/public/query-filter.test.ts`
Expected: FAIL — module not found

**Step 3: Implement query filter parser**

Create `apps/api/src/public/query-filter.ts`:

```typescript
import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { entries } from '@/database/schema'

const VALID_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in'] as const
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
      operatorStr === 'in'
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
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun test src/public/query-filter.test.ts`
Expected: PASS

**Step 5: Extend findVisibleByCollection to accept filters**

In `apps/api/src/entries/entries.repository.ts`, update `PublicVisibilityFilters` (lines 28-33):

```typescript
import type { SQL } from 'drizzle-orm'

export interface PublicVisibilityFilters {
  collectionId: string
  page?: number
  perPage?: number
  now?: string
  extraConditions?: SQL[]
  orderByClause?: SQL
}
```

Update `findVisibleByCollection` (lines 102-127) to apply extra conditions and custom sort:

```typescript
  async findVisibleByCollection(
    db: Database,
    filters: PublicVisibilityFilters
  ): Promise<{ rows: EntryRow[]; total: number }> {
    const {
      collectionId,
      page = 1,
      perPage = 20,
      now = new Date().toISOString(),
      extraConditions = [],
      orderByClause,
    } = filters

    const baseConditions = [
      eq(entries.collectionId, collectionId),
      inArray(entries.status, ['published', 'scheduled']),
      or(isNull(entries.publishAt), lte(entries.publishAt, now)),
      or(isNull(entries.unpublishAt), gt(entries.unpublishAt, now)),
    ]

    const where = and(...baseConditions, ...extraConditions)
    const offset = (page - 1) * perPage

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(entries)
      .where(where)
    const total = countResult[0]?.count ?? 0

    const query = db
      .select()
      .from(entries)
      .where(where)
      .limit(perPage)
      .offset(offset)

    const rows = orderByClause
      ? await query.orderBy(orderByClause)
      : await query.orderBy(desc(entries.createdAt))

    return { rows, total }
  },
```

**Step 6: Run existing entries repository tests**

Run: `cd apps/api && bun test src/tests/entries/`
Expected: PASS (new fields are optional, no breaking changes)

**Step 7: Thread filters through publicService.getCollectionList**

In `apps/api/src/public/public.service.ts`, add import:

```typescript
import type { ParsedFilter, ParsedSort } from '@/public/query-filter'
import { buildDrizzleConditions, buildSortClause, hashFilterParams } from '@/public/query-filter'
```

Update `getCollectionList` params (line 105) to accept optional filters:

```typescript
  async getCollectionList(params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
    page: number
    perPage: number
    tenantId?: string
    filters?: ParsedFilter[]
    sort?: ParsedSort
  }): Promise<PublicResult<{ payload: unknown; cache: PublicCacheMeta }>> {
```

Update the cache key (line 116) to include filter hash:

```typescript
    const { db, kv, collectionSlug, locale, page, perPage, tenantId, filters = [], sort } = params
    const filterHash = hashFilterParams(filters, sort)
    const baseKey = `snapshot:${collectionSlug}:${locale}:list:${page}:${perPage}:${filterHash}`
```

When generating the snapshot on cache miss, build and pass filter conditions:

```typescript
      const extraConditions = buildDrizzleConditions(filters)
      const orderByClause = buildSortClause(sort)

      const generatedSnapshot = await snapshotService.generateListSnapshot(
        db,
        collectionSlug,
        locale,
        tenantId,
        { page, perPage },
        { extraConditions, orderByClause }
      )
```

**Step 8: Update snapshot service to accept query options**

In `apps/api/src/cache/snapshot.service.ts`, update `generateListSnapshot` signature to accept optional query options:

```typescript
  async generateListSnapshot(
    db: Database,
    collectionSlug: string,
    locale: string,
    tenantId?: string,
    pagination?: { page: number; perPage: number },
    queryOptions?: {
      extraConditions?: SQL[]
      orderByClause?: SQL
    }
  )
```

Forward to the repository call:

```typescript
    const { rows, total } = await entriesRepository.findVisibleByCollection(db, {
      collectionId: collection.id,
      page: pagination?.page ?? 1,
      perPage: pagination?.perPage ?? 20,
      ...queryOptions,
    })
```

**Step 9: Update public controller to parse query filters**

In `apps/api/src/public/public.controller.ts`, add import:

```typescript
import { parsePublicFilters } from '@/public/query-filter'
```

Update the list endpoint handler (around line 101). After `const perPage = ...` (line 104), add:

```typescript
      const rawQuery = ctx.query as Record<string, string | undefined>
      const { filters, sort } = parsePublicFilters(rawQuery)
```

Pass to the service call (line 110):

```typescript
      const result = await publicService.getCollectionList({
        db,
        kv,
        collectionSlug: params.collection,
        locale: (query.locale as string) || 'en',
        page,
        perPage,
        tenantId: tenantCtx?.tenant.id,
        filters,
        sort,
      })
```

Update the query schema (line 158-162) to add `sort`:

```typescript
    {
      query: t.Object({
        locale: t.Optional(t.String()),
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
        sort: t.Optional(t.String()),
      }),
    }
```

**Step 10: Run all public, cache, and entries tests**

Run: `cd apps/api && bun test src/tests/public/ src/tests/cache/ src/tests/entries/`
Expected: PASS

**Step 11: Commit**

```bash
git add apps/api/src/public/query-filter.ts apps/api/src/public/query-filter.test.ts \
  apps/api/src/public/public.controller.ts apps/api/src/public/public.service.ts \
  apps/api/src/entries/entries.repository.ts apps/api/src/cache/snapshot.service.ts
git commit -m "feat: add structured query filters and sort to public list API"
```

---

## Execution Order

Tasks are independent but this order minimizes merge conflicts:

1. **Task 1** (LRU cache) — modifies `kv.service.ts` internals only
2. **Task 2** (namespace TTLs) — modifies `kv.service.ts` constants + `cors-cache.ts`
3. **Task 3** (query filters) — modifies public API layer + snapshot service + entries repository

Tasks 1 and 2 both touch `kv.service.ts` so run sequentially. Task 3 is independent of 1 and 2.

## Public API Examples (After Task 3)

```bash
# Filter by JSON field value
GET /api/public/articles?filter[data.category]=tech

# Filter with operator
GET /api/public/articles?filter[data.price][gte]=100

# Multiple filters (AND)
GET /api/public/articles?filter[data.category]=tech&filter[data.featured][eq]=true

# Filter with IN operator
GET /api/public/articles?filter[data.tags][in]=javascript,typescript

# Sort descending by creation date
GET /api/public/articles?sort=-createdAt

# Sort by JSON field
GET /api/public/articles?sort=-data.publishedDate

# Combined: filter + sort + pagination
GET /api/public/articles?filter[data.category]=tech&sort=-createdAt&page=2&perPage=10
```
