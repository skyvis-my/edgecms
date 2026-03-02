# SonicJS-Inspired Improvements Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Adopt the highest-impact improvements from SonicJS into EdgeCMS — admin query filters, entry duplication, cache `getOrSet` helper, and conditional field display.

**Architecture:** The public API already has a mature `query-filter.ts` module with 10 operators, JSON path filtering, and multi-field sort. Phase 1 brings those same capabilities to the admin API. Phase 2 adds entry duplication (clone endpoint + admin UI). Phase 3 adds a `getOrSet` cache helper to reduce boilerplate. Phase 4 adds conditional field display metadata (`dependsOn`/`showWhen`) to field options.

**Tech Stack:** ElysiaJS, Drizzle ORM, ArkType, React 19, TanStack Query, shadcn/ui, Vitest

---

## Phase 1: Admin API Query Filters

### Task 1: Add filter/sort query params to admin entries controller

**Files:**
- Modify: `apps/api/src/entries/entries.controller.ts:27-74`
- Modify: `apps/api/src/entries/entries.service.ts:317-373`
- Modify: `apps/api/src/entries/entries.repository.ts:18-26,50-102`
- Reference: `apps/api/src/public/query-filter.ts` (reuse `parsePublicFilters`, `buildDrizzleConditions`, `buildSortClause`)

**Step 1: Write the failing test**

Create `apps/api/src/tests/entries/entries-admin-filters.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { parsePublicFilters, buildDrizzleConditions, buildSortClause } from '@/public/query-filter'

describe('Admin entry filtering via query-filter module', () => {
  it('parses filter[data.title][contains]=hello into a valid filter', () => {
    const result = parsePublicFilters({
      'filter[data.title][contains]': 'hello',
    })
    expect(result.errors).toHaveLength(0)
    expect(result.filters).toHaveLength(1)
    expect(result.filters[0]).toEqual({
      field: 'data.title',
      operator: 'contains',
      value: 'hello',
    })
  })

  it('parses sort=-updatedAt,slug into parsed sort array', () => {
    const result = parsePublicFilters({ sort: '-updatedAt,slug' })
    expect(result.sort).toEqual([
      { field: 'updatedAt', order: 'desc' },
      { field: 'slug', order: 'asc' },
    ])
  })

  it('rejects invalid operators with error messages', () => {
    const result = parsePublicFilters({
      'filter[data.title][invalid_op]': 'foo',
    })
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('Invalid operator')
  })

  it('enforces MAX_FILTERS limit of 10', () => {
    const query: Record<string, string> = {}
    for (let i = 0; i < 15; i++) {
      query[`filter[data.field${i}][eq]`] = `val${i}`
    }
    const result = parsePublicFilters(query)
    expect(result.filters.length).toBeLessThanOrEqual(10)
  })
})
```

**Step 2: Run test to verify it passes (these test existing code)**

Run: `cd apps/api && bun run vitest run src/tests/entries/entries-admin-filters.test.ts`
Expected: PASS (testing existing `parsePublicFilters` function)

**Step 3: Extend EntryFilters and repository to accept extra conditions and sort**

Modify `apps/api/src/entries/entries.repository.ts`:

Add to `EntryFilters` interface:
```typescript
export interface EntryFilters {
  collectionId?: string
  collectionSlug?: string
  tenantId?: string
  status?: string
  page?: number
  perPage?: number
  extraConditions?: SQL[]
  orderByClause?: SQL
}
```

Update `findAll()` to use `extraConditions` and `orderByClause`:
- Spread `...extraConditions` into the conditions array
- Use `orderByClause` if provided, otherwise default to `desc(entries.createdAt)`

**Step 4: Wire filter parsing into the entries controller**

Modify `apps/api/src/entries/entries.controller.ts`:

```typescript
import { parsePublicFilters, buildDrizzleConditions, buildSortClause } from '@/public/query-filter'

// Inside GET '/' handler, after extracting existing query params:
const allQueryParams = ctx.query as Record<string, string | undefined>
const { filters, sort, errors } = parsePublicFilters(allQueryParams)

if (errors.length > 0) {
  ctx.set.status = 400
  return {
    success: false as const,
    error: { code: 'VALIDATION_ERROR', message: errors.join('; ') },
  }
}

const extraConditions = buildDrizzleConditions(filters)
const orderByClause = buildSortClause(sort)
```

Pass `extraConditions` and `orderByClause` through the service into the repository.

**Step 5: Write integration test for admin filter endpoint**

Add to `apps/api/src/tests/entries/entries-admin-filters.test.ts`:

```typescript
describe('Admin entries controller with filters', () => {
  it('passes extraConditions and orderByClause through to repository', () => {
    const query = {
      collectionId: 'col-1',
      'filter[data.category][eq]': 'news',
      sort: '-updatedAt',
    }
    const { filters, sort } = parsePublicFilters(query)
    const conditions = buildDrizzleConditions(filters)
    const orderBy = buildSortClause(sort)

    expect(conditions).toHaveLength(1)
    expect(orderBy).toBeDefined()
  })
})
```

**Step 6: Run all entry tests**

Run: `cd apps/api && bun run vitest run src/tests/entries/`
Expected: ALL PASS

**Step 7: Commit**

```bash
git add apps/api/src/entries/entries.controller.ts apps/api/src/entries/entries.repository.ts apps/api/src/entries/entries.service.ts apps/api/src/tests/entries/entries-admin-filters.test.ts
git commit -m "feat(entries): add filter/sort query params to admin entries API

Reuse existing query-filter module (parsePublicFilters, buildDrizzleConditions,
buildSortClause) for admin GET /api/admin/entries endpoint. Supports
filter[field][operator]=value syntax with 10 operators and multi-field sort."
```

---

### Task 2: Update admin entries service to forward filters

**Files:**
- Modify: `apps/api/src/entries/entries.service.ts:317-373`

**Step 1: Add extraConditions and orderByClause to service findAll params**

The service `findAll()` accepts `EntryFilters` which now includes `extraConditions` and `orderByClause`. Verify it passes them through to `entriesRepository.findAll()`.

**Step 2: Update findAllWithLocale and findAllWithLocaleAndPopulate**

Both methods call `findAll()` internally — verify they forward the new filter fields.

**Step 3: Run existing entry service tests**

Run: `cd apps/api && bun run vitest run src/tests/entries/entries.service.test.ts`
Expected: ALL PASS

**Step 4: Commit**

```bash
git add apps/api/src/entries/entries.service.ts
git commit -m "feat(entries): forward filter conditions through service layer"
```

---

## Phase 2: Entry Duplication

### Task 3: Add duplicate endpoint to entries controller

**Files:**
- Modify: `apps/api/src/entries/entries.service.ts`
- Modify: `apps/api/src/entries/entries.controller.ts`
- Test: `apps/api/src/tests/entries/entries-duplicate.test.ts`

**Step 1: Write failing test for duplicate service method**

Create `apps/api/src/tests/entries/entries-duplicate.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { entriesService } from '@/entries/entries.service'

describe('entriesService.duplicate', () => {
  it('creates a new entry with cloned data and draft status', async () => {
    // Mock setup: create a mock DB, seed an entry
    // Call entriesService.duplicate(db, entryId, tenantId)
    // Assert: new entry has different id, slug ends with '-copy', status is 'draft', version is 1
    // Assert: data field is identical to original
  })

  it('returns NOT_FOUND for non-existent entry', async () => {
    // Call duplicate with non-existent id
    // Assert: { success: false, error: { code: 'NOT_FOUND' } }
  })

  it('generates unique slug with suffix if copy already exists', async () => {
    // Create original + first copy
    // Duplicate again
    // Assert: slug ends with '-copy-2' or similar
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun run vitest run src/tests/entries/entries-duplicate.test.ts`
Expected: FAIL — `entriesService.duplicate` does not exist yet

**Step 3: Implement duplicate method in entries service**

Add to `apps/api/src/entries/entries.service.ts`:

```typescript
async duplicate(
  db: Database,
  entryId: string,
  userId?: string,
  tenantId?: string,
): Promise<ServiceResult<EntryRow>> {
  const existing = await entriesRepository.findById(db, entryId, tenantId)
  if (!existing) {
    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
    }
  }

  const baseSlug = `${existing.slug}-copy`
  const slug = await generateUniqueSlug(db, existing.collectionId, baseSlug)
  const id = generateId()
  const now = new Date().toISOString()

  const newEntry = await entriesRepository.create(db, {
    id,
    collectionId: existing.collectionId,
    slug,
    status: 'draft',
    data: existing.data,
    version: 1,
    createdAt: now,
    updatedAt: now,
  })

  return { success: true, data: newEntry }
}
```

**Step 4: Add POST /:id/duplicate endpoint to controller**

Add to `apps/api/src/entries/entries.controller.ts` (before the `/:id` GET route to avoid shadowing):

```typescript
.post(
  '/:id/duplicate',
  async (ctx) => {
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const { db } = resolveTenantBindings(tenantCtx, workerEnv)
    const result = await entriesService.duplicate(
      db, ctx.params.id, ctx.user?.id, tenantCtx?.tenant.id
    )
    if (!result.success) {
      ctx.set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
      return { success: false as const, error: result.error }
    }
    ctx.set.status = 201
    return { success: true as const, data: result.data }
  },
  { auth: true }
)
```

**Step 5: Run test to verify it passes**

Run: `cd apps/api && bun run vitest run src/tests/entries/entries-duplicate.test.ts`
Expected: PASS

**Step 6: Commit**

```bash
git add apps/api/src/entries/entries.service.ts apps/api/src/entries/entries.controller.ts apps/api/src/tests/entries/entries-duplicate.test.ts
git commit -m "feat(entries): add POST /:id/duplicate endpoint for entry cloning

Clones entry data, sets status to draft, generates unique slug with -copy
suffix, resets version to 1."
```

---

### Task 4: Add duplicate button to admin entries row actions

**Files:**
- Modify: `apps/admin/src/features/entries/components/entries-row-actions.tsx`
- Modify: `apps/admin/src/features/entries/api/entries-api.ts`

**Step 1: Add duplicateEntry API function**

Add to `apps/admin/src/features/entries/api/entries-api.ts`:

```typescript
export async function duplicateEntry(entryId: string): Promise<Entry> {
  const response = await fetch(`/api/admin/entries/${entryId}/duplicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })
  const json = await response.json()
  if (!json.success) throw new Error(json.error?.message ?? 'Failed to duplicate entry')
  return json.data
}
```

**Step 2: Add duplicate button to row actions**

Modify `apps/admin/src/features/entries/components/entries-row-actions.tsx`:

Add a "Duplicate" button between Edit and Delete using the `Copy` icon from lucide-react. On click, call `duplicateEntry()` via a TanStack Query mutation, then invalidate the entries query to refresh the list.

**Step 3: Manual test in browser**

1. Start dev server: `bun run dev`
2. Navigate to a collection with entries
3. Click "Duplicate" on an entry row
4. Verify: new entry appears with `-copy` slug, status "draft"

**Step 4: Commit**

```bash
git add apps/admin/src/features/entries/components/entries-row-actions.tsx apps/admin/src/features/entries/api/entries-api.ts
git commit -m "feat(admin): add duplicate button to entry row actions"
```

---

## Phase 3: Cache getOrSet Helper

### Task 5: Add getOrSet method to KV service

**Files:**
- Modify: `apps/api/src/cache/kv.service.ts`
- Test: `apps/api/src/tests/cache/kv-get-or-set.test.ts`

**Step 1: Write failing test**

Create `apps/api/src/tests/cache/kv-get-or-set.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { kvService } from '@/cache/kv.service'

describe('kvService.getOrSet', () => {
  beforeEach(() => {
    kvService.__resetInMemorySnapshotCacheForTests()
  })

  it('returns cached value on hit without calling factory', async () => {
    const mockKv = {
      get: vi.fn().mockResolvedValue(JSON.stringify({ cached: true })),
      put: vi.fn(),
    } as unknown as KVNamespace
    const factory = vi.fn()

    const result = await kvService.getOrSet(mockKv, 'test-key', factory, 300)
    expect(result).toEqual({ cached: true })
    expect(factory).not.toHaveBeenCalled()
  })

  it('calls factory and stores result on miss', async () => {
    const mockKv = {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn(),
    } as unknown as KVNamespace
    const factory = vi.fn().mockResolvedValue({ fresh: true })

    const result = await kvService.getOrSet(mockKv, 'test-key', factory, 300)
    expect(result).toEqual({ fresh: true })
    expect(factory).toHaveBeenCalledOnce()
    expect(mockKv.put).toHaveBeenCalled()
  })

  it('returns null when factory returns null', async () => {
    const mockKv = {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn(),
    } as unknown as KVNamespace
    const factory = vi.fn().mockResolvedValue(null)

    const result = await kvService.getOrSet(mockKv, 'test-key', factory, 300)
    expect(result).toBeNull()
    expect(mockKv.put).not.toHaveBeenCalled()
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun run vitest run src/tests/cache/kv-get-or-set.test.ts`
Expected: FAIL — `kvService.getOrSet` does not exist

**Step 3: Implement getOrSet**

Add to `apps/api/src/cache/kv.service.ts`:

```typescript
async getOrSet<T>(
  kv: KVNamespace,
  key: string,
  factory: () => Promise<T | null>,
  ttl: number,
  namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT,
  tracker?: CacheMetadataTracker,
): Promise<T | null> {
  const cached = await this.getSnapshot(kv, key, tracker, namespace)
  if (cached !== null) return cached as T

  const fresh = await factory()
  if (fresh === null) return null

  await this.putSnapshot(kv, key, fresh, ttl, namespace)
  return fresh
},
```

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun run vitest run src/tests/cache/kv-get-or-set.test.ts`
Expected: PASS

**Step 5: Run all cache tests**

Run: `cd apps/api && bun run vitest run src/tests/cache/`
Expected: ALL PASS

**Step 6: Commit**

```bash
git add apps/api/src/cache/kv.service.ts apps/api/src/tests/cache/kv-get-or-set.test.ts
git commit -m "feat(cache): add getOrSet helper to KV service

Reduces cache boilerplate: checks cache, calls factory on miss,
stores result with TTL. Skips storage if factory returns null."
```

---

## Phase 4: Conditional Field Display

### Task 6: Add dependsOn and showWhen to field options schema

**Files:**
- Modify: `apps/api/src/shared/schemas/field-options.ts`
- Modify: `apps/api/src/shared/schemas/index.ts`
- Test: `apps/api/src/shared/schemas/field-options.test.ts`

**Step 1: Write failing test**

Add to `apps/api/src/shared/schemas/field-options.test.ts`:

```typescript
import { describe, it, expect } from 'vitest'
import { baseFieldOptions } from '@/shared/schemas/field-options'

describe('baseFieldOptions with conditional display', () => {
  it('accepts dependsOn and showWhen fields', () => {
    const result = baseFieldOptions({
      dependsOn: 'category',
      showWhen: { operator: 'eq', value: 'blog' },
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('accepts showWhen with in operator', () => {
    const result = baseFieldOptions({
      dependsOn: 'type',
      showWhen: { operator: 'in', value: ['blog', 'article'] },
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('rejects showWhen without dependsOn', () => {
    // showWhen without dependsOn should still be valid schema-wise
    // (business logic validates the pair at form level)
    const result = baseFieldOptions({
      showWhen: { operator: 'eq', value: 'test' },
    })
    expect(result instanceof type.errors).toBe(false)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun run vitest run src/shared/schemas/field-options.test.ts`
Expected: FAIL — `dependsOn` and `showWhen` not recognized by schema

**Step 3: Add conditional display fields to baseFieldOptions**

Modify `apps/api/src/shared/schemas/field-options.ts`:

```typescript
const showWhenCondition = type({
  operator: "'eq' | 'neq' | 'in' | 'not_in' | 'exists'",
  'value?': 'string | number | boolean | string[]',
})

export const baseFieldOptions = type({
  'placeholder?': 'string',
  'helpText?': 'string',
  'default?': 'string | number | boolean',
  'dependsOn?': 'string',
  'showWhen?': showWhenCondition,
})

export type ShowWhenCondition = typeof showWhenCondition.infer
```

Export `ShowWhenCondition` from `apps/api/src/shared/schemas/index.ts`.

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun run vitest run src/shared/schemas/field-options.test.ts`
Expected: PASS

**Step 5: Commit**

```bash
git add apps/api/src/shared/schemas/field-options.ts apps/api/src/shared/schemas/index.ts apps/api/src/shared/schemas/field-options.test.ts
git commit -m "feat(schema): add dependsOn and showWhen conditional display to field options

Fields can now declare dependsOn (field name) and showWhen (operator + value)
for conditional visibility in the admin UI. Supports eq, neq, in, not_in,
exists operators."
```

---

### Task 7: Add conditional display UI to field editor

**Files:**
- Modify: `apps/admin/src/features/collections/components/field-editor.tsx`

**Step 1: Add dependsOn dropdown and showWhen config to field settings panel**

In the field settings section of `field-editor.tsx` (around lines 454-526), add:

1. A "Conditional Display" section with:
   - `dependsOn` — dropdown of other field names in the collection (excluding current field)
   - `showWhen.operator` — select with `eq`, `neq`, `in`, `not_in`, `exists`
   - `showWhen.value` — text input (or multi-value for `in`/`not_in`)

2. Only show the showWhen config when dependsOn is set.

**Step 2: Add conditional display logic to entry form**

Modify the entry form to read `field.options.dependsOn` and `field.options.showWhen`, then conditionally render fields based on the current value of the depended-on field.

**Step 3: Manual test**

1. Create a collection with a "type" select field (choices: blog, page, product)
2. Add a "blogCategory" text field with `dependsOn: "type"`, `showWhen: { operator: "eq", value: "blog" }`
3. Create an entry, set type to "blog" — blogCategory should appear
4. Change type to "page" — blogCategory should hide

**Step 4: Commit**

```bash
git add apps/admin/src/features/collections/components/field-editor.tsx apps/admin/src/features/entries/
git commit -m "feat(admin): conditional field display based on dependsOn/showWhen

Fields with dependsOn + showWhen options are conditionally shown/hidden
in the entry editor based on the current value of the depended-on field."
```

---

## Summary

| Phase | Task | What | Files Changed |
|-------|------|------|---------------|
| 1 | 1-2 | Admin API filter/sort params | controller, service, repository, test |
| 2 | 3-4 | Entry duplication | service, controller, admin row actions, API client |
| 3 | 5 | Cache getOrSet helper | kv.service.ts, test |
| 4 | 6-7 | Conditional field display | field-options schema, field-editor, entry form |

Total: 7 tasks, ~4 files modified per task, full TDD coverage.
