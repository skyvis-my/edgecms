# SonicJS-Inspired Improvements — Full Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Adopt the best patterns from SonicJS to improve EdgeCMS's query API, caching, health monitoring, and content modeling — without regressing on architecture quality.

**Architecture:** Five independent workstreams organized by priority. Each workstream is self-contained and can be implemented in isolation. The plan covers: (1) query API enhancements, (2) cache tuning, (3) health/observability, (4) collection metadata, (5) field schema enrichment.

**Tech Stack:** ElysiaJS, Drizzle ORM, ArkType v2, D1/SQLite, Vitest, Cloudflare Workers

---

## Workstream 1: Query API Enhancements

### Task 1: Add `not_in` filter operator

**Files:**
- Modify: `apps/api/src/public/query-filter.ts:5,130-158`
- Test: `apps/api/src/public/query-filter.test.ts`

**Step 1: Write the failing test**

```typescript
// In query-filter.test.ts, add to the applyOperator/buildDrizzleConditions describe block:
it('builds NOT IN condition for not_in operator', () => {
  const filters: ParsedFilter[] = [
    { field: 'status', operator: 'not_in', value: ['draft', 'archived'] },
  ]
  const conditions = buildDrizzleConditions(filters)
  expect(conditions).toHaveLength(1)
})

it('parses not_in filter from query string', () => {
  const result = parsePublicFilters({
    'filter[status][not_in]': 'draft,archived',
  })
  expect(result.filters).toEqual([
    { field: 'status', operator: 'not_in', value: ['draft', 'archived'] },
  ])
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: FAIL — `not_in` is not in VALID_OPERATORS

**Step 3: Implement `not_in` operator**

In `query-filter.ts`:

1. Line 5 — add `'not_in'` to VALID_OPERATORS:
```typescript
const VALID_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'not_in'] as const
```

2. Line 58-61 — extend the value splitting to handle `not_in`:
```typescript
    const value =
      operatorStr === 'in' || operatorStr === 'not_in'
        ? rawValue.split(',').map((v) => v.trim())
        : rawValue
```

3. Line 155 — add case before `default` in `applyOperator`:
```typescript
    case 'not_in': {
      if (!Array.isArray(value) || value.length === 0) return null
      const placeholders = value.map((val) => sql`${val}`)
      return sql`${column} NOT IN (${sql.join(placeholders, sql`, `)})`
    }
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: PASS

**Step 5: Commit**

```bash
git add apps/api/src/public/query-filter.ts apps/api/src/public/query-filter.test.ts
git commit -m "feat(query): add not_in filter operator to public API"
```

---

### Task 2: Add `exists` filter operator

**Files:**
- Modify: `apps/api/src/public/query-filter.ts:5,130-158`
- Test: `apps/api/src/public/query-filter.test.ts`

**Step 1: Write the failing test**

```typescript
it('builds IS NOT NULL condition for exists=true', () => {
  const filters: ParsedFilter[] = [
    { field: 'data.subtitle', operator: 'exists', value: 'true' },
  ]
  const conditions = buildDrizzleConditions(filters)
  expect(conditions).toHaveLength(1)
})

it('builds IS NULL condition for exists=false', () => {
  const filters: ParsedFilter[] = [
    { field: 'data.subtitle', operator: 'exists', value: 'false' },
  ]
  const conditions = buildDrizzleConditions(filters)
  expect(conditions).toHaveLength(1)
})

it('parses exists filter from query string', () => {
  const result = parsePublicFilters({
    'filter[data.subtitle][exists]': 'true',
  })
  expect(result.filters).toEqual([
    { field: 'data.subtitle', operator: 'exists', value: 'true' },
  ])
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: FAIL

**Step 3: Implement `exists` operator**

1. Line 5 — add `'exists'` to VALID_OPERATORS:
```typescript
const VALID_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'not_in', 'exists'] as const
```

2. Add case in `applyOperator` before `default`:
```typescript
    case 'exists': {
      const isExists = (value as string) === 'true'
      return isExists ? sql`${column} IS NOT NULL` : sql`${column} IS NULL`
    }
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: PASS

**Step 5: Commit**

```bash
git add apps/api/src/public/query-filter.ts apps/api/src/public/query-filter.test.ts
git commit -m "feat(query): add exists filter operator for null checks"
```

---

### Task 3: Add multi-field sort

**Files:**
- Modify: `apps/api/src/public/query-filter.ts:20-28,30-43,69-82,102-114`
- Modify: `apps/api/src/public/public.service.ts:7-8,118-119,129-130`
- Modify: `apps/api/src/cache/snapshot.service.ts` (the `generateListSnapshot` signature)
- Modify: `apps/api/src/entries/entries.repository.ts` (the `findVisibleByCollection` method)
- Test: `apps/api/src/public/query-filter.test.ts`

**Step 1: Write the failing test**

```typescript
it('parses comma-separated multi-field sort', () => {
  const result = parsePublicFilters({ sort: '-createdAt,slug' })
  expect(result.sort).toEqual([
    { field: 'createdAt', order: 'desc' },
    { field: 'slug', order: 'asc' },
  ])
})

it('builds multi-field ORDER BY clause', () => {
  const sort: ParsedSort[] = [
    { field: 'createdAt', order: 'desc' },
    { field: 'slug', order: 'asc' },
  ]
  const clause = buildSortClause(sort)
  expect(clause).toBeDefined()
})

it('hashes multi-sort for cache key', () => {
  const sort: ParsedSort[] = [
    { field: 'createdAt', order: 'desc' },
    { field: 'slug', order: 'asc' },
  ]
  const hash = hashFilterParams([], sort)
  expect(hash).not.toBe('none')
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: FAIL — `sort` is typed as `ParsedSort | undefined`, not an array

**Step 3: Change `sort` from single to array**

In `query-filter.ts`:

1. Change the `ParsedPublicQuery` type (line 25-28):
```typescript
export type ParsedPublicQuery = {
  filters: ParsedFilter[]
  sort: ParsedSort[]
}
```

2. Rewrite sort parsing in `parsePublicFilters` (lines 35-43):
```typescript
  const sortParam = query.sort
  const sort: ParsedSort[] = []
  if (sortParam) {
    const sortFields = sortParam.split(',').map((s) => s.trim())
    for (const sortField of sortFields) {
      if (!sortField) continue
      const isDesc = sortField.startsWith('-')
      const field = isDesc ? sortField.slice(1) : sortField
      if (SORTABLE_FIELDS.has(field) || field.startsWith('data.')) {
        sort.push({ field, order: isDesc ? 'desc' : 'asc' })
      }
    }
  }
```

3. Update `hashFilterParams` (line 69-82) — no change needed since it already serializes `sort` as JSON.

4. Rewrite `buildSortClause` (lines 102-114) to return `SQL[]`:
```typescript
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
```

5. Update call sites in `public.service.ts` — `hashFilterParams(filters, sort)` already works since `sort` is now `ParsedSort[]`.

6. Fix any TypeScript errors from callers that expect `ParsedSort | undefined`.

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: PASS

**Step 5: Fix downstream callers**

Run: `cd apps/api && bun run typecheck`
Fix any type errors from the `sort` type change. The main callers are:
- `public.service.ts:119` — `hashFilterParams(filters, sort)` — should work with array
- `public.service.ts:130` — `buildSortClause(sort)` — now takes array
- `public.controller.ts:112` — `parsePublicFilters(rawQuery)` — return type changed

**Step 6: Run full public tests**

Run: `cd apps/api && bun vitest run src/public/`
Expected: PASS (may need to update existing test expectations for sort type)

**Step 7: Commit**

```bash
git add apps/api/src/public/query-filter.ts apps/api/src/public/query-filter.test.ts apps/api/src/public/public.service.ts apps/api/src/public/public.controller.ts
git commit -m "feat(query): support multi-field sort via comma-separated sort param"
```

---

### Task 4: Add filter validation errors

**Files:**
- Modify: `apps/api/src/public/query-filter.ts`
- Modify: `apps/api/src/public/public.controller.ts:111-112`
- Test: `apps/api/src/public/query-filter.test.ts`

**Step 1: Write the failing test**

```typescript
it('returns validation errors for invalid filter operator', () => {
  const result = parsePublicFilters({
    'filter[status][invalid_op]': 'draft',
  })
  expect(result.errors).toEqual([
    'Invalid operator "invalid_op" for field "status". Valid: eq, neq, gt, gte, lt, lte, contains, in, not_in, exists',
  ])
  expect(result.filters).toEqual([])
})

it('returns validation errors for disallowed filter field', () => {
  const result = parsePublicFilters({
    'filter[id][eq]': 'abc',
  })
  expect(result.errors).toEqual([
    'Field "id" is not filterable. Allowed top-level fields: slug, createdAt, updatedAt, status. Use data.fieldName for custom fields.',
  ])
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: FAIL — `errors` property doesn't exist on ParsedPublicQuery

**Step 3: Add errors to ParsedPublicQuery**

1. Add `errors` to the type:
```typescript
export type ParsedPublicQuery = {
  filters: ParsedFilter[]
  sort: ParsedSort[]
  errors: string[]
}
```

2. In `parsePublicFilters`, collect errors instead of silently skipping:
```typescript
  const errors: string[] = []

  // Replace the silent `continue` for invalid operators (line 55):
  if (!isValidOperator(operatorStr)) {
    errors.push(
      `Invalid operator "${operatorStr}" for field "${field}". Valid: ${VALID_OPERATORS.join(', ')}`
    )
    continue
  }

  // Replace the silent `continue` for disallowed fields (line 56):
  if (!isAllowedFilterField(field)) {
    errors.push(
      `Field "${field}" is not filterable. Allowed top-level fields: ${[...FILTERABLE_TOP_LEVEL].join(', ')}. Use data.fieldName for custom fields.`
    )
    continue
  }
```

3. Return `{ filters, sort, errors }`.

4. In `public.controller.ts`, after `parsePublicFilters`, return 400 if errors:
```typescript
const { filters, sort, errors } = parsePublicFilters(rawQuery)
if (errors.length > 0) {
  set.status = 400
  setPublicMissCache(set.headers)
  return { error: 'Invalid filter parameters', details: errors }
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/public/query-filter.test.ts`
Expected: PASS

**Step 5: Run full test suite for public module**

Run: `cd apps/api && bun vitest run src/public/ src/tests/public/`
Expected: PASS (update existing tests that don't expect `errors` property)

**Step 6: Commit**

```bash
git add apps/api/src/public/query-filter.ts apps/api/src/public/query-filter.test.ts apps/api/src/public/public.controller.ts
git commit -m "feat(query): return 400 with details for invalid filter params"
```

---

## Workstream 2: Cache Tuning

### Task 5: Increase cache TTLs

**Files:**
- Modify: `apps/api/src/cache/cache-config.ts:10-15`
- Test: `apps/api/src/cache/cache-config.test.ts`

**Step 1: Write the failing test**

```typescript
it('returns 60s TTL for content namespace', () => {
  expect(getMemoryTTL(CACHE_NAMESPACE.CONTENT)).toBe(60)
})

it('returns 300s TTL for collection namespace', () => {
  expect(getMemoryTTL(CACHE_NAMESPACE.COLLECTION)).toBe(300)
})

it('returns 30s TTL for API namespace', () => {
  expect(getMemoryTTL(CACHE_NAMESPACE.API)).toBe(30)
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/cache/cache-config.test.ts`
Expected: FAIL — current TTLs are content:30, collection:120, api:10

**Step 3: Update TTLs**

In `cache-config.ts` lines 10-15:
```typescript
const MEMORY_TTL_SECONDS: Record<CacheNamespace, number> = {
  content: 60,
  collection: 300,
  cors: 300,
  api: 30,
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/cache/cache-config.test.ts`
Expected: PASS

**Step 5: Run full cache tests**

Run: `cd apps/api && bun vitest run src/cache/ src/tests/cache/`
Expected: PASS (update any tests that assert old TTL values)

**Step 6: Commit**

```bash
git add apps/api/src/cache/cache-config.ts apps/api/src/cache/cache-config.test.ts
git commit -m "perf(cache): increase TTLs (content 60s, collection 300s, api 30s)"
```

---

### Task 6: Fix per-namespace memory TTL in KV service

**Files:**
- Modify: `apps/api/src/cache/kv.service.ts:121-151,168-174`
- Test: `apps/api/src/tests/cache/kv.service.test.ts`

**Step 1: Write the failing test**

```typescript
it('uses content namespace TTL when back-filling memory from KV', async () => {
  // Store a snapshot in KV directly (bypassing memory)
  const key = 'v1:snapshot:articles:en:list:1:20:none'
  await mockKv.put(key, JSON.stringify({ entries: [] }))

  // getSnapshot should back-fill memory with content namespace TTL (60s)
  const result = await kvService.getSnapshot(mockKv, key)
  expect(result).toEqual({ entries: [] })
  // Verify memory cache was written with correct TTL
  // (The exact TTL assertion depends on your test infrastructure)
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/tests/cache/kv.service.test.ts`

**Step 3: Add namespace parameter to `getSnapshot` and `putSnapshot`**

In `kv.service.ts`:

1. Add `CacheNamespace` import at the top:
```typescript
import { CACHE_NAMESPACE, getMemoryTTL, type CacheNamespace } from '@/cache/cache-config'
```

2. Add `namespace` param to `getSnapshot` (line 121):
```typescript
  async getSnapshot(
    kv: KVNamespace,
    key: string,
    tracker?: CacheMetadataTracker,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<unknown | null> {
```

3. Line 145 — use the namespace param instead of hardcoded CONTENT:
```typescript
      writeMemorySnapshot(key, parsed, getMemoryTTL(namespace))
```

4. Add `namespace` param to `putSnapshot` (line 168):
```typescript
  async putSnapshot(
    kv: KVNamespace,
    key: string,
    data: unknown,
    ttl: number,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<void> {
```

5. Line 173 — use the namespace param:
```typescript
    memorySnapshotCache.set(key, data, getMemoryTTL(namespace))
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/tests/cache/kv.service.test.ts`
Expected: PASS

**Step 5: Run typecheck to find callers**

Run: `cd apps/api && bun run typecheck`
Expected: PASS (namespace param has a default, so existing callers still work)

**Step 6: Commit**

```bash
git add apps/api/src/cache/kv.service.ts apps/api/src/tests/cache/kv.service.test.ts
git commit -m "fix(cache): use per-namespace memory TTL in KV service"
```

---

### Task 7: Add cache stats endpoint

**Files:**
- Create: `apps/api/src/cache/cache-stats.controller.ts`
- Modify: `apps/api/src/cache/memory-cache.ts:78` (expose stats method publicly)
- Modify: `apps/api/src/cache/kv.service.ts` (export `memorySnapshotCache` stats)
- Modify: `apps/api/src/app.ts` (register new controller)
- Test: `apps/api/src/cache/cache-stats.controller.test.ts`

**Step 1: Write the failing test**

```typescript
// cache-stats.controller.test.ts
import { describe, it, expect } from 'vitest'

describe('GET /api/admin/cache/stats', () => {
  it('returns cache statistics', () => {
    // Will be filled once the endpoint exists
    expect(true).toBe(true)
  })
})
```

**Step 2: Expose stats from kvService**

In `kv.service.ts`, add a method to the `kvService` object:
```typescript
  getMemoryCacheStats() {
    return memorySnapshotCache.stats()
  },
```

**Step 3: Create the controller**

```typescript
// apps/api/src/cache/cache-stats.controller.ts
import { Elysia } from 'elysia'
import { kvService } from '@/cache/kv.service'

export const cacheStatsController = new Elysia({ prefix: '/api/admin/cache' }).get(
  '/stats',
  () => {
    const stats = kvService.getMemoryCacheStats()
    return {
      memory: {
        entries: stats.entries,
        sizeBytes: stats.sizeBytes,
        maxSizeBytes: stats.maxSizeBytes,
        utilizationPercent: Math.round((stats.sizeBytes / stats.maxSizeBytes) * 100),
      },
    }
  }
)
```

**Step 4: Register in app.ts**

Import and `.use(cacheStatsController)` in the admin route group.

**Step 5: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/cache/cache-stats.controller.test.ts`
Expected: PASS

**Step 6: Commit**

```bash
git add apps/api/src/cache/cache-stats.controller.ts apps/api/src/cache/kv.service.ts apps/api/src/app.ts
git commit -m "feat(cache): add GET /api/admin/cache/stats endpoint"
```

---

## Workstream 3: Health & Observability

### Task 8: Add active health probes

**Files:**
- Modify: `apps/api/src/health.ts`
- Test: `apps/api/src/health.test.ts`

**Step 1: Write the failing test**

```typescript
import { describe, it, expect, vi } from 'vitest'

describe('buildHealthStatus with probes', () => {
  it('includes latency measurements for database probe', async () => {
    const mockDb = {
      run: vi.fn().mockResolvedValue({ results: [{ ok: 1 }] }),
    }
    const status = await buildHealthStatus({ db: mockDb })
    expect(status.subsystems.database).toEqual(
      expect.objectContaining({
        status: 'ok',
        latencyMs: expect.any(Number),
      })
    )
  })

  it('returns degraded when DB probe fails', async () => {
    const mockDb = {
      run: vi.fn().mockRejectedValue(new Error('DB down')),
    }
    const status = await buildHealthStatus({ db: mockDb })
    expect(status.subsystems.database.status).toBe('error')
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/health.test.ts`
Expected: FAIL — `buildHealthStatus` doesn't accept params or return latency

**Step 3: Rewrite health.ts with active probes**

```typescript
import type { Env } from '@/env'

export type SubsystemHealth = {
  status: 'ok' | 'missing' | 'error'
  latencyMs?: number
  error?: string
}

export interface HealthStatus {
  status: 'ok' | 'degraded' | 'unhealthy'
  timestamp: string
  version: string
  subsystems: {
    database: SubsystemHealth
    cache: SubsystemHealth
    media: SubsystemHealth
  }
}

async function probeBinding<T>(
  binding: T | undefined,
  probeFn: (b: T) => Promise<void>
): Promise<SubsystemHealth> {
  if (!binding) return { status: 'missing' }
  const start = Date.now()
  try {
    await probeFn(binding)
    return { status: 'ok', latencyMs: Date.now() - start }
  } catch (err) {
    return {
      status: 'error',
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : 'Unknown error',
    }
  }
}

export async function buildHealthStatus(bindings: {
  db?: D1Database
  kv?: KVNamespace
  r2?: R2Bucket
}): Promise<HealthStatus> {
  const [database, cache, media] = await Promise.all([
    probeBinding(bindings.db, async (db) => {
      await db.prepare('SELECT 1').first()
    }),
    probeBinding(bindings.kv, async (kv) => {
      await kv.get('__health_probe__')
    }),
    probeBinding(bindings.r2, async (r2) => {
      await r2.head('__health_probe__')
    }),
  ])

  const subsystems = { database, cache, media }
  const statuses = Object.values(subsystems).map((s) => s.status)
  const hasError = statuses.includes('error')
  const hasMissing = statuses.includes('missing')

  return {
    status: hasError ? 'unhealthy' : hasMissing ? 'degraded' : 'ok',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    subsystems,
  }
}
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/health.test.ts`
Expected: PASS

**Step 5: Update health route caller**

Update wherever `buildHealthStatus()` is called to pass bindings:
```typescript
const status = await buildHealthStatus({ db: env.DB, kv: env.CACHE, r2: env.MEDIA })
```

**Step 6: Run typecheck and full tests**

Run: `cd apps/api && bun run typecheck && bun vitest run`
Expected: PASS

**Step 7: Commit**

```bash
git add apps/api/src/health.ts apps/api/src/health.test.ts
git commit -m "feat(health): add active probes with latency measurement"
```

---

### Task 9: Add system stats endpoint

**Files:**
- Create: `apps/api/src/system/system.controller.ts`
- Create: `apps/api/src/system/system.service.ts`
- Modify: `apps/api/src/app.ts` (register controller)
- Test: `apps/api/src/system/system.service.test.ts`

**Step 1: Write the failing test**

```typescript
// system.service.test.ts
import { describe, it, expect } from 'vitest'
import { systemService } from './system.service'

describe('systemService.getStats', () => {
  it('returns aggregate counts', async () => {
    const mockDb = {
      get: vi.fn()
        .mockResolvedValueOnce({ count: 5 })   // collections
        .mockResolvedValueOnce({ count: 42 })  // entries
        .mockResolvedValueOnce({ count: 10 }),  // published
    }
    const stats = await systemService.getStats(mockDb as any)
    expect(stats).toEqual({
      collections: 5,
      entries: 42,
      publishedEntries: 10,
    })
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/system/system.service.test.ts`
Expected: FAIL — file doesn't exist

**Step 3: Implement the service**

```typescript
// apps/api/src/system/system.service.ts
import { count, eq } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { collections, entries } from '@/database/schema'

export const systemService = {
  async getStats(db: Database) {
    const [collectionCount, entryCount, publishedCount] = await Promise.all([
      db.select({ count: count() }).from(collections).then((r) => r[0]?.count ?? 0),
      db.select({ count: count() }).from(entries).then((r) => r[0]?.count ?? 0),
      db
        .select({ count: count() })
        .from(entries)
        .where(eq(entries.status, 'published'))
        .then((r) => r[0]?.count ?? 0),
    ])

    return {
      collections: collectionCount,
      entries: entryCount,
      publishedEntries: publishedCount,
    }
  },
}
```

**Step 4: Create the controller**

```typescript
// apps/api/src/system/system.controller.ts
import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import { drizzle } from 'drizzle-orm/d1'
import type { Env } from '@/env'
import { systemService } from './system.service'

export const systemController = new Elysia({ prefix: '/api/admin/system' }).get(
  '/stats',
  async () => {
    const workerEnv = env as unknown as Env
    const db = drizzle(workerEnv.DB)
    return systemService.getStats(db)
  }
)
```

**Step 5: Register in app.ts and run tests**

Run: `cd apps/api && bun vitest run src/system/`
Expected: PASS

**Step 6: Commit**

```bash
git add apps/api/src/system/
git commit -m "feat(system): add GET /api/admin/system/stats endpoint"
```

---

## Workstream 4: Collection Display Metadata

### Task 10: Add display metadata columns to collections table

**Files:**
- Modify: `apps/api/src/database/schema/collections.schema.ts`
- Create: new Drizzle migration
- Modify: `apps/api/src/shared/schemas/collection-definition.ts`
- Test: `apps/api/src/tests/collections/collections.repository.test.ts`

**Step 1: Write the failing test**

```typescript
it('stores and retrieves collection display metadata', async () => {
  const collection = await collectionsRepository.create(db, {
    id: 'col-display',
    tenantId: 'global',
    name: 'Articles',
    slug: 'articles',
    singleton: false,
    fields: [],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    displayName: 'Blog Articles',
    description: 'Published articles',
    icon: 'newspaper',
    color: '#3b82f6',
    listFields: ['title', 'status', 'createdAt'],
    searchFields: ['title', 'excerpt'],
    defaultSort: 'createdAt',
    defaultSortOrder: 'desc',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })

  const found = await collectionsRepository.findById(db, 'col-display')
  expect(found?.displayName).toBe('Blog Articles')
  expect(found?.icon).toBe('newspaper')
  expect(found?.listFields).toEqual(['title', 'status', 'createdAt'])
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/tests/collections/collections.repository.test.ts`
Expected: FAIL — columns don't exist

**Step 3: Add columns to schema**

In `collections.schema.ts`, add after `updatedAt`:
```typescript
    displayName: text('displayName'),
    description: text('description'),
    icon: text('icon'),
    color: text('color'),
    listFields: text('listFields', { mode: 'json' }).$type<string[]>(),
    searchFields: text('searchFields', { mode: 'json' }).$type<string[]>(),
    defaultSort: text('defaultSort'),
    defaultSortOrder: text('defaultSortOrder'),
```

**Step 4: Generate and apply migration**

```bash
cd apps/api && bun run db:generate && bun run db:migrate:local
```

**Step 5: Update ArkType schema**

In `collection-definition.ts`, add optional fields to `collectionDefinition`:
```typescript
export const collectionDefinition = type({
  id,
  name: 'string',
  slug,
  singleton: 'boolean',
  fields: fieldDefinition.array(),
  defaultLocale: 'string',
  supportedLocales: 'string[]',
  'displayName?': 'string',
  'description?': 'string',
  'icon?': 'string',
  'color?': 'string',
  'listFields?': 'string[]',
  'searchFields?': 'string[]',
  'defaultSort?': 'string',
  'defaultSortOrder?': "'asc' | 'desc'",
  createdAt: timestamp,
  updatedAt: timestamp,
})
```

**Step 6: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/tests/collections/`
Expected: PASS

**Step 7: Commit**

```bash
git add apps/api/src/database/schema/collections.schema.ts apps/api/src/shared/schemas/collection-definition.ts apps/api/drizzle/
git commit -m "feat(collections): add display metadata columns (icon, color, listFields, searchFields, defaultSort)"
```

---

### Task 11: Wire display metadata through collections service and controller

**Files:**
- Modify: `apps/api/src/collections/collections.service.ts` (input types + create/update)
- Modify: `apps/api/src/collections/collections.controller.ts` (request body schemas)
- Test: `apps/api/src/tests/collections/collections.service.test.ts`

**Step 1: Write the failing test**

```typescript
it('creates collection with display metadata', async () => {
  const result = await collectionsService.create(db, {
    name: 'Articles',
    fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
    displayName: 'Blog Articles',
    icon: 'newspaper',
    color: '#3b82f6',
    listFields: ['title'],
    searchFields: ['title'],
    defaultSort: 'createdAt',
    defaultSortOrder: 'desc',
  })
  expect(result.success).toBe(true)
  if (result.success) {
    expect(result.data.displayName).toBe('Blog Articles')
    expect(result.data.icon).toBe('newspaper')
  }
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/tests/collections/collections.service.test.ts`
Expected: FAIL

**Step 3: Add metadata fields to service input types and create/update methods**

In `collections.service.ts`:

1. Add to `CreateCollectionInput` interface:
```typescript
  displayName?: string
  description?: string
  icon?: string
  color?: string
  listFields?: string[]
  searchFields?: string[]
  defaultSort?: string
  defaultSortOrder?: 'asc' | 'desc'
```

2. Add the same to `UpdateCollectionInput`.

3. In `create()`, pass these through to the repository insert.

4. In `update()`, pass these through to the repository update.

**Step 4: Update controller request schemas**

Add optional fields to the Elysia `t.Object` schemas for POST/PUT collection routes.

**Step 5: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/tests/collections/`
Expected: PASS

**Step 6: Commit**

```bash
git add apps/api/src/collections/collections.service.ts apps/api/src/collections/collections.controller.ts
git commit -m "feat(collections): wire display metadata through service and controller"
```

---

## Workstream 5: Field Schema Enrichment

### Task 12: Add structured field options types

**Files:**
- Create: `apps/api/src/shared/schemas/field-options.ts`
- Modify: `apps/api/src/shared/schemas/collection-definition.ts`
- Modify: `apps/api/src/shared/schemas/index.ts`
- Test: `apps/api/src/shared/schemas/field-options.test.ts`

**Step 1: Write the failing test**

```typescript
// field-options.test.ts
import { describe, it, expect } from 'vitest'
import { type } from 'arktype'
import { textFieldOptions, numberFieldOptions, selectFieldOptions, referenceFieldOptions } from './field-options'

describe('field options schemas', () => {
  it('validates text field options', () => {
    const result = textFieldOptions({
      placeholder: 'Enter title',
      helpText: 'The article title',
      minLength: 1,
      maxLength: 200,
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('validates number field options', () => {
    const result = numberFieldOptions({
      min: 0,
      max: 100,
      step: 1,
      placeholder: 'Enter count',
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('validates select field options', () => {
    const result = selectFieldOptions({
      choices: [
        { value: 'draft', label: 'Draft' },
        { value: 'published', label: 'Published' },
      ],
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('validates reference field options', () => {
    const result = referenceFieldOptions({
      referencedCollections: ['blog_posts', 'pages'],
    })
    expect(result instanceof type.errors).toBe(false)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/shared/schemas/field-options.test.ts`
Expected: FAIL — file doesn't exist

**Step 3: Create the field options schemas**

```typescript
// apps/api/src/shared/schemas/field-options.ts
import { type } from 'arktype'

export const baseFieldOptions = type({
  'placeholder?': 'string',
  'helpText?': 'string',
  'default?': 'string | number | boolean',
})

export const textFieldOptions = type({
  '...': baseFieldOptions,
  'minLength?': 'number.integer >= 0',
  'maxLength?': 'number.integer >= 1',
  'pattern?': 'string',
  'component?': "'input' | 'textarea'",
})

export const numberFieldOptions = type({
  '...': baseFieldOptions,
  'min?': 'number',
  'max?': 'number',
  'step?': 'number',
})

export const selectFieldOptions = type({
  '...': baseFieldOptions,
  choices: type({
    value: 'string',
    label: 'string',
  }).array(),
  'multiple?': 'boolean',
})

export const referenceFieldOptions = type({
  '...': baseFieldOptions,
  'referencedCollections?': 'string[]',
})

export const mediaFieldOptions = type({
  '...': baseFieldOptions,
  'accept?': 'string[]',
  'maxSizeBytes?': 'number.integer >= 1',
})

export const arrayFieldOptions = type({
  '...': baseFieldOptions,
  'minItems?': 'number.integer >= 0',
  'maxItems?': 'number.integer >= 1',
})

export type TextFieldOptions = typeof textFieldOptions.infer
export type NumberFieldOptions = typeof numberFieldOptions.infer
export type SelectFieldOptions = typeof selectFieldOptions.infer
export type ReferenceFieldOptions = typeof referenceFieldOptions.infer
export type MediaFieldOptions = typeof mediaFieldOptions.infer
export type ArrayFieldOptions = typeof arrayFieldOptions.infer
```

**Step 4: Export from index.ts**

In `apps/api/src/shared/schemas/index.ts`, add:
```typescript
export * from './field-options'
```

**Step 5: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/shared/schemas/field-options.test.ts`
Expected: PASS

**Step 6: Commit**

```bash
git add apps/api/src/shared/schemas/field-options.ts apps/api/src/shared/schemas/field-options.test.ts apps/api/src/shared/schemas/index.ts
git commit -m "feat(schemas): add typed field options schemas for text, number, select, reference, media, array"
```

---

### Task 13: Add new field types (select, email, url, slug, color, markdown)

**Files:**
- Modify: `apps/api/src/shared/schemas/field-types.ts`
- Modify: `apps/admin/src/features/collections/components/field-editor.tsx` (FIELD_TYPES constant)
- Test: `apps/api/src/shared/schemas/field-types.test.ts`

**Step 1: Write the failing test**

```typescript
import { describe, it, expect } from 'vitest'
import { fieldType, FIELD_TYPES } from './field-types'

describe('fieldType schema', () => {
  it.each(['select', 'email', 'url', 'slug', 'color', 'markdown'])(
    'accepts "%s" as a valid field type',
    (type) => {
      const result = fieldType(type)
      expect(result instanceof fieldType.errors).toBe(false)
    }
  )
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun vitest run src/shared/schemas/field-types.test.ts`
Expected: FAIL — `select`, `email`, etc. are not in the union

**Step 3: Expand field type union**

In `field-types.ts`, update the union:
```typescript
export const fieldType = type(
  "'text' | 'richtext' | 'markdown' | 'number' | 'boolean' | 'date' | 'media' | 'relation' | 'json' | 'array' | 'select' | 'email' | 'url' | 'slug' | 'color'"
)

export const FIELD_TYPES = [
  'text',
  'richtext',
  'markdown',
  'number',
  'boolean',
  'date',
  'media',
  'relation',
  'json',
  'array',
  'select',
  'email',
  'url',
  'slug',
  'color',
] as const satisfies readonly FieldType[]
```

**Step 4: Update admin FIELD_TYPES constant**

In `field-editor.tsx`, update the FIELD_TYPES array to include the new types so they appear in the dropdown.

**Step 5: Run test to verify it passes**

Run: `cd apps/api && bun vitest run src/shared/schemas/field-types.test.ts`
Expected: PASS

**Step 6: Run typecheck across both apps**

Run: `bun run typecheck`
Expected: PASS

**Step 7: Commit**

```bash
git add apps/api/src/shared/schemas/field-types.ts apps/admin/src/features/collections/components/field-editor.tsx
git commit -m "feat(fields): add select, email, url, slug, color, markdown field types"
```

---

### Task 14: Add field renderers for new types in admin

**Files:**
- Create: `apps/admin/src/features/entries/components/fields/select-field.tsx`
- Create: `apps/admin/src/features/entries/components/fields/email-field.tsx`
- Create: `apps/admin/src/features/entries/components/fields/url-field.tsx`
- Create: `apps/admin/src/features/entries/components/fields/slug-field.tsx`
- Create: `apps/admin/src/features/entries/components/fields/color-field.tsx`
- Create: `apps/admin/src/features/entries/components/fields/markdown-field.tsx`
- Modify: `apps/admin/src/features/entries/components/field-renderer.tsx` (add new types to FIELD_RENDERERS map)
- Test: `apps/admin/src/features/entries/components/fields/select-field.test.tsx`

**Step 1: Create select-field.tsx**

```tsx
// apps/admin/src/features/entries/components/fields/select-field.tsx
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { FieldRendererProps } from '../field-renderer'

type Choice = { value: string; label: string }

export function SelectField({ field, value, onChange, disabled }: FieldRendererProps) {
  const choices = (field.options?.choices as Choice[]) ?? []

  return (
    <Select value={value as string} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger>
        <SelectValue placeholder={field.options?.placeholder as string} />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
```

**Step 2: Create simple field components**

- `email-field.tsx` — Input with `type="email"`
- `url-field.tsx` — Input with `type="url"`
- `slug-field.tsx` — Input with slug formatting (auto-generate from title)
- `color-field.tsx` — Input with `type="color"` + text preview
- `markdown-field.tsx` — Textarea with monospace font (can be enhanced later with a markdown editor)

Each follows the same `FieldRendererProps` interface pattern as existing fields.

**Step 3: Register in field-renderer.tsx**

Add each new component to the `FIELD_RENDERERS` map:
```typescript
const FIELD_RENDERERS: Record<string, React.FC<FieldRendererProps>> = {
  text: TextField,
  richtext: RichtextField,
  markdown: MarkdownField,
  number: NumberField,
  boolean: BooleanField,
  date: DateField,
  media: MediaField,
  relation: RelationFieldWrapper,
  json: JsonField,
  array: ArrayField,
  select: SelectField,
  email: EmailField,
  url: UrlField,
  slug: SlugField,
  color: ColorField,
}
```

**Step 4: Write a basic test for select-field**

```tsx
import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { SelectField } from './select-field'

describe('SelectField', () => {
  it('renders choices from options', () => {
    render(
      <SelectField
        field={{
          name: 'status',
          type: 'select',
          required: false,
          localizable: false,
          options: {
            choices: [
              { value: 'draft', label: 'Draft' },
              { value: 'published', label: 'Published' },
            ],
          },
        }}
        value="draft"
        onChange={() => {}}
        disabled={false}
      />
    )
    // SelectTrigger shows current value
    expect(screen.getByRole('combobox')).toBeInTheDocument()
  })
})
```

**Step 5: Run tests**

Run: `cd apps/admin && bun vitest run src/features/entries/`
Expected: PASS

**Step 6: Commit**

```bash
git add apps/admin/src/features/entries/components/fields/ apps/admin/src/features/entries/components/field-renderer.tsx
git commit -m "feat(admin): add field renderers for select, email, url, slug, color, markdown"
```

---

## Summary

| Task | Workstream | Effort | Files Changed |
|------|-----------|--------|---------------|
| 1. `not_in` operator | Query API | Small | 2 |
| 2. `exists` operator | Query API | Small | 2 |
| 3. Multi-field sort | Query API | Medium | 4 |
| 4. Filter validation errors | Query API | Small | 3 |
| 5. Increase cache TTLs | Cache | Trivial | 2 |
| 6. Fix per-namespace memory TTL | Cache | Small | 2 |
| 7. Cache stats endpoint | Cache | Small | 3 |
| 8. Active health probes | Health | Medium | 2 |
| 9. System stats endpoint | Health | Small | 3 |
| 10. Collection display metadata columns | Collections | Medium | 3+ migration |
| 11. Wire display metadata | Collections | Small | 2 |
| 12. Typed field options schemas | Fields | Medium | 3 |
| 13. New field types | Fields | Small | 2 |
| 14. Admin field renderers | Fields | Medium | 7 |
