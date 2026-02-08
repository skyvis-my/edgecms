# EdgeCMS Architecture & Structure Review

**Date:** 2026-02-08
**Scope:** Full codebase — `apps/api/src/` and `apps/admin/src/`

---

## Overall Assessment

The codebase is **well-architected overall**. The 3-layer pattern (controller → service → repository) is remarkably consistent across the API, and the frontend follows solid feature-based organization with good TanStack Query patterns. The issues below are about consistency gaps, not fundamental design problems.

### What Was Done Well

**API:**
- Consistent controller-service-repository pattern across all feature slices
- Controllers are genuinely thin — parse input, call service, map HTTP status
- Service layer owns all business logic (slug generation, validation, locale processing, version conflicts)
- Repository layer exclusively uses Drizzle — no service imports `eq`, `and`, or schema tables directly
- Consistent error envelope format: `{ success: true, data }` / `{ success: false, error: { code, message } }`
- Auth pattern correctly applied — `{ auth: true }` macro on all protected routes
- Command engine is well-architected with proper separation of concerns
- Multi-tenant routing follows spec correctly

**Admin:**
- Query key factory pattern well-applied across features
- Offline-first mutation infrastructure (`use-offline-mutation.ts`) is a well-designed abstraction
- Auth flow properly implemented with session caching and `beforeLoad` guard
- Global error handling at QueryCache level (401 auto-signout, 500 navigation)
- Eden client has solid API envelope unwrapping, CSRF management, and tenant-prefixed routing

---

## CRITICAL (Must Fix) — 7 Issues

### API Layer Violations

#### C1. Raw D1 queries in RBAC — Layer Violation

**File:** `apps/api/src/auth/rbac.ts:48-57,116-128`

Uses `d1.prepare()` directly, bypassing both Drizzle and the repository layer. This runs on every authenticated request and sets a bad precedent.

```typescript
// Lines 48-57 — should be in usersRepository
const persistedRole = await d1
  .prepare('SELECT role FROM user WHERE id = ?1 LIMIT 1')
  .bind(sessionUser.id)
  .first<{ role?: string | null }>()

// Lines 116-128 — should be in tenantsRepository
const membership = await d1
  .prepare(`SELECT tu.role AS role FROM tenant_users tu ...`)
  .bind(actorId, tenantSlug)
  .first<{ role?: string | null }>()
```

**Fix:** Move queries to `usersRepository.findRoleById()` and `tenantsRepository.findMembershipRole()`.

#### C2. Raw D1 query in bootstrap endpoint

**File:** `apps/api/src/app.ts:208`

The `/api/bootstrap/status` endpoint queries D1 directly instead of going through a repository.

**Fix:** Add `usersRepository.countAll(db)` method.

#### C3. Direct repo call in CORS handler

**File:** `apps/api/src/app.ts:55`

CORS origin resolver calls `tenantsRepository.findBySlug()` directly, bypassing the service layer.

**Fix:** Use `tenantsService.findByIdOrSlug()` instead.

### Frontend Duplication

#### C4. Triple `slugify` duplication

**Files:**
- `apps/admin/src/features/entries/components/entry-form.tsx:41-48`
- `apps/admin/src/features/collections/components/collection-form.tsx:24-31`
- `apps/admin/src/features/tenants/pages/tenant-form.tsx:60-67`

Identical function in 3 files.

**Fix:** Extract to `src/lib/slugify.ts`.

#### C5. Inconsistent locale constants

**Files:**
- `apps/admin/src/features/collections/components/collection-form.tsx:36-49` — 12 locales without region codes
- `apps/admin/src/features/tenants/pages/tenant-form.tsx:96-108` — 12 locales with region codes (en-US, en-GB, zh-CN, zh-TW)

These two lists will produce inconsistent locale data depending on which form creates it.

**Fix:** Create shared `src/lib/locales.ts` with a single canonical list.

#### C6. Placeholder dashboard content

**File:** `apps/admin/src/features/dashboard/index.tsx`

Contains hardcoded "$45,231.89", "+2350 Subscriptions", "+12,234 Sales" — unmodified shadcn/ui starter kit content. Meaningless for a headless CMS.

**Fix:** Replace with actual CMS metrics (entry counts, recent activity) or remove entirely.

#### C7. Duplicate `getCurrentTenantSlug`

**Files:**
- `apps/admin/src/features/tenants/api.ts:138-140`
- `apps/admin/src/lib/eden-client.ts:54-59`

Both read `localStorage.getItem('edgecms:active-tenant')` independently.

**Fix:** Single source of truth in `tenants/api.ts`, imported by eden-client.

---

## IMPORTANT (Should Fix) — 17 Issues

### API Consistency

#### I1. `ServiceResult<T>` type duplicated 5x

Same type defined identically in:
- `collections/collections.service.ts:5`
- `entries/entries.service.ts:6`
- `tenants/tenants.service.ts:9`
- `webhooks/webhooks.service.ts:6`
- `versioning/versioning.service.ts:6`

**Fix:** Extract to `shared/types/result.ts`.

#### I2. `Env` import path split: `@/main` vs `@/env`

24 files import `Env` from `@/main`, 3 files import from `@/env`. The `main.ts` simply re-exports from `env.ts`.

**Fix:** Standardize all imports to `@/env` (canonical source). Eliminates circular dependency risk.

#### I3. Assets controller uses full paths instead of prefix pattern

**File:** `apps/api/src/assets/assets.controller.ts`

Only controller without `{ prefix }` — uses full `/api/admin/assets/...` paths while every other controller uses relative paths with prefix.

**Fix:** Add `{ prefix: '/api/admin/assets' }` and use relative paths.

#### I4. Tenants controller uses unique private helpers

**File:** `apps/api/src/tenants/tenants.controller.ts:12-25`

Uses private `getDb()`, `ok()`, `fail()` helpers not found in any other controller. Others use `resolveTenantBindings()`.

**Fix:** Align with the pattern used by other controllers.

#### I5. Commands feature has no `commands.service.ts`

`engine.ts` acts as the service layer but doesn't follow the naming convention. Justified deviation since the command engine is architecturally different from CRUD features.

**Fix:** Document as intentional, or rename `engine.ts` → `commands.service.ts`.

#### I6. AI controller contains orchestration logic

**File:** `apps/api/src/ai/ai.controller.ts:70-108`

Command enrichment, dry-run branching, and execution loop are business logic that belongs in the AI service.

**Fix:** Move to `ai.service.ts`.

#### I7. Entries controller contains populate logic

**File:** `apps/api/src/entries/entries.controller.ts:48-60,107-113`

Param parsing, depth clamping, and `relationsResolver.populate()` orchestration should be in the service.

**Fix:** Move to `entries.service.ts`.

#### I8. Elysia `t.Object()` vs ArkType schema duplication

All controllers use Elysia's TypeBox (`t.Object()`) for body/query validation, while shared schemas use ArkType. This duplicates schema definitions.

**Fix:** Bridge ArkType schemas to Elysia validators, or document as intentional deviation.

### Frontend Consistency

#### I9. API file organization inconsistent

| Pattern | Features |
|---------|----------|
| `api/` subdirectory | collections, entries |
| Flat `api.ts` | assets, tenants, users, versioning, webhooks, ai |

**Fix:** Standardize. For features with multiple API concerns, `api/` subdirectory is more scalable.

#### I10. Mutation pattern inconsistency

| Pattern | Features |
|---------|----------|
| `useOfflineMutation` | collections, tenants, webhooks |
| Command system (`useExecuteCommand`) | entries, relations |
| Plain `useMutation` | assets |

Assets have no offline capability. Entries lose the optimistic update pattern.

**Fix:** Document which pattern to use when. Consider whether assets should support offline queuing.

#### I11. Missing barrel exports for most features

Only `ai`, `sync`, and `webhooks` have proper barrel `index.ts` files. Features like `scheduling`, `versioning`, `commands`, `assets`, `dashboard`, `errors` have none.

**Fix:** Add `index.ts` barrel exports to all features.

#### I12. Page component organization inconsistent

| Pattern | Features |
|---------|----------|
| `index.tsx` as page | collections, entries, users, dashboard |
| `pages/` subdirectory | tenants, scheduling, sync |

**Fix:** Pick one convention and apply everywhere.

#### I13. Header boilerplate repeated in every page

Every page repeats:
```tsx
<Header fixed>
  <Search />
  <div className='ms-auto flex items-center space-x-4'>
    <ThemeSwitch />
    <ConfigDrawer />
    <ProfileDropdown />
  </div>
</Header>
```

Appears in collections, entries, entry-create, entry-edit, users, scheduling, and dashboard.

**Fix:** Extract into `AuthenticatedLayout` or a shared `<PageShell>` wrapper.

#### I14. Query key naming: singular vs plural

| Inconsistent | Expected |
|-------------|----------|
| `tenantKeys` | `tenantsKeys` |
| `versionKeys` | `versionsKeys` |

**Fix:** Rename to plural form for consistency with `collectionsKeys`, `entriesKeys`, etc.

#### I15. Query key structure inconsistency

entries/versions use hierarchical pattern:
```typescript
entriesKeys = {
  all: ['entries'],
  lists: () => [...entriesKeys.all, 'list'],
  list: (params) => [...entriesKeys.lists(), params],
  details: () => [...entriesKeys.all, 'detail'],
  detail: (id) => [...entriesKeys.details(), id],
}
```

Others use flat pattern:
```typescript
collectionsKeys = {
  all: ['collections'],
  detail: (id) => ['collections', id],
}
```

**Fix:** Standardize to hierarchical pattern (more precise cache invalidation).

#### I16. Users API validates response with Zod, others don't

Only feature using runtime validation on API response:
```typescript
const users = await edenGet<unknown>('/admin/users')
return usersQuerySchema.parse({ users }).users
```

**Fix:** Either add response validation to all features or remove from users.

#### I17. Inline error display duplicated across pages

Same error banner JSX:
```tsx
{error && (
  <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
    Failed to load X. Please try again.
  </div>
)}
```

Copied across 4+ page components.

**Fix:** Extract to shared `<ErrorBanner message="..." />` component.

---

## SUGGESTIONS (Nice to Have) — 11 Issues

| # | Issue | Description |
|---|-------|-------------|
| S1 | `slugify` also duplicated in API | Both `collections.service.ts` and `entries.service.ts` have identical copies. Extract to shared utility. |
| S2 | `env as unknown as Env` cast repeated | Almost every controller. Create a typed Elysia plugin/derive. |
| S3 | Dynamic import in tenant middleware | `await import('@/auth/auth')` could be static import. |
| S4 | Public repo wraps other repos thinly | Indirection layer may not add value. |
| S5 | ESLint comment in Oxlint project | `main.tsx:26` has `// eslint-disable-next-line` — no-op artifact. |
| S6 | Empty `features/plugins/` directory | Exists but contains nothing. Remove or document. |
| S7 | Redundant Zustand auth store | Single `signOut` method that just delegates to auth-client. |
| S8 | Inconsistent form error patterns | Raw `<p>` tags vs shadcn/ui `<FormMessage>`. |
| S9 | Missing `staleTime` on stable queries | Version history data rarely changes but uses default 10s stale time. |
| S10 | `as` type assertions in API hooks | Command system returns `unknown`; consumers cast with `as`. Add `CommandResult<T>`. |
| S11 | Route search schemas not co-located | Defined in route files instead of feature directories. |

---

## Priority Execution Plan

### Phase 1: Extract Shared Utilities (Highest Impact, Lowest Effort)

Fixes: C4, C5, C7, I1, S1

1. Create `apps/admin/src/lib/slugify.ts` — shared slugify function
2. Create `apps/admin/src/lib/locales.ts` — canonical locale list
3. Consolidate `getCurrentTenantSlug` into single location
4. Create `apps/api/src/shared/types/result.ts` — shared `ServiceResult<T>`
5. Create `apps/api/src/shared/utils/slugify.ts` — shared API slugify
6. Update all consumers to use shared utilities

### Phase 2: Fix Layer Violations (Highest Severity)

Fixes: C1, C2, C3

1. Add `usersRepository.findRoleById()` and `usersRepository.countAll()`
2. Add `tenantsRepository.findMembershipRole()`
3. Update `rbac.ts` to use repository methods
4. Update `app.ts` bootstrap to use repository
5. Update CORS handler to use tenant service

### Phase 3: Controller Cleanup

Fixes: I3, I4, I6, I7

1. Refactor assets controller to use prefix pattern
2. Align tenants controller with standard pattern
3. Move AI orchestration logic to `ai.service.ts`
4. Move entries populate logic to `entries.service.ts`

### Phase 4: Frontend Consistency

Fixes: I13, I14, I15, I17

1. Extract header into `<PageShell>` or `AuthenticatedLayout`
2. Create shared `<ErrorBanner>` component
3. Standardize query key naming (plural)
4. Standardize query key structure (hierarchical)

### Phase 5: Organizational Cleanup

Fixes: I2, I5, I9, I11, I12, C6

1. Standardize `Env` imports to `@/env`
2. Standardize API file organization pattern
3. Add barrel exports to all features
4. Standardize page component location
5. Replace or remove placeholder dashboard

### Phase 6: Documentation & Minor Fixes

Fixes: I8, I10, S2-S11

1. Document Elysia TypeBox vs ArkType decision
2. Document mutation pattern guidelines
3. Clean up minor artifacts (ESLint comments, empty dirs, etc.)

---

# Performance Review

**Date:** 2026-02-08
**Scope:** Full codebase — `apps/api/src/` and `apps/admin/src/`

---

## API Performance Issues

### P1. Missing Database Indexes (HIGH)

**File:** `apps/api/src/database/schema/`

| Table | Missing Index | Impact |
|-------|---------------|--------|
| `user` | `email` | Full table scan on user lookups |
| `session` | `userId` | Full table scan on session lookups (every auth request) |
| `account` | `userId` | Full table scan on OAuth account lookups |
| `tenant_users` | `userId` | Full table scan to find user's tenants |
| `change_log` | `tenantScope`, `(tenantScope, sequence)` | Inefficient multi-tenant sync pulls |
| `webhooks` | `(enabled, eventType)` | Slow webhook subscription queries (only has `enabled` index) |

Tables with adequate indexes: `entries`, `collections`, `relations`, `webhook_deliveries`.

**Fix:** Add Drizzle indexes to schema files, generate migration.

### P2. Duplicate Collection Lookups in Public Service (HIGH)

**File:** `apps/api/src/public/public.service.ts`

Three functions each call `findCollectionBySlug()` twice redundantly:
- `getCollectionList()` — lines 91 AND 120
- `getCollectionEntry()` — lines 170 AND 188
- `getSingletonEntry()` — lines 219 AND 256

**Impact:** 1-2 extra DB round trips per public API request on cache miss.

**Fix:** Cache the collection lookup result in a local variable; reuse it.

### P3. Webhook Event Bus Blocks Request Path (HIGH)

**File:** `apps/api/src/webhooks/event-bus.ts:138-167`

`emit()` uses `await Promise.allSettled(callbacks.map(...))`, blocking the command response until ALL webhook listeners complete.

**Impact:** Slow webhook delivery (network I/O) directly increases API response latency.

**Fix:** Fire webhooks asynchronously without awaiting. Use `ctx.waitUntil()` (Cloudflare Workers) or a microtask queue.

### P4. Relations Resolver Queries All Relations Per Entry (MEDIUM)

**File:** `apps/api/src/relations/relations.resolver.ts:62`

```typescript
const allRelations = await relationsRepository.findBySourceEntry(db, entry.id)
```

Queries ALL relations for each entry, then filters by `fieldName` in JavaScript. For deep population (depth 3+), this multiplies unnecessary queries.

**Fix:** Add `fieldName` parameter to `findBySourceEntry()` to filter at the SQL level.

### P5. Cache Invalidation Parses Same Keys Twice (MEDIUM)

**File:** `apps/api/src/cache/invalidation.service.ts:93-170`

`invalidateByTags()` calls `parseSnapshotKey()` on the same keys at lines 114 AND 148. Redundant parsing in nested loops.

**Fix:** Cache parsed results in a Map on first pass; reuse in second pass.

### P6. Slug Conflict Detection Uses Sequential Queries (MEDIUM)

**File:** `apps/api/src/collections/collections.service.ts:138-147`

```typescript
while (await collectionsRepository.findBySlug(db, slug, tenantId)) {
  slug = `${baseSlug}-${suffix}`
  suffix++
}
```

Worst case: 100+ sequential queries if many slugs conflict.

**Fix:** Use INSERT with UNIQUE constraint, catch conflict error, retry with incremented suffix. Or query existing slugs matching pattern in one query.

### P7. Asset Bulk Delete — Unbounded Concurrent Queries (MEDIUM)

**File:** `apps/api/src/assets/assets.service.ts:144-179`

`deleteMany()` fires N concurrent `findById()` queries via `Promise.all(uniqueIds.map(...))` with no concurrency limit. Also unbounded `Promise.all()` on R2 delete operations.

**Fix:** Use batched query (`WHERE id IN (...)`) and limit R2 concurrency with `Promise.allSettled()` in chunks.

### P8. O(n^2) Deduplication in Semantic Search (LOW)

**File:** `apps/api/src/assets/assets.service.ts:245-254`

```typescript
for (const candidate of lexicalFallback) {
  if (!combined.some((asset) => asset.id === candidate.id)) { // O(n) lookup per candidate
    combined.push(candidate)
  }
}
```

**Fix:** Use a `Set<string>` for O(1) ID lookups.

### P9. Asset Variant DB Inserts Not Batched (LOW)

**File:** `apps/api/src/assets/assets.service.ts:80-83`

Individual inserts for each variant instead of a single batch insert.

**Fix:** Use Drizzle `db.insert(table).values([...variants])`.

---

## Frontend Performance Issues

### P10. Waterfall Requests — Collection Then Entries (HIGH)

**File:** `apps/admin/src/features/entries/index.tsx:40-52`

```typescript
const { data: collection } = useCollectionByIdentifier(collectionId)
const { data: entriesResponse } = useEntries({
  collectionId: collection?.id,
  enabled: !!collection?.id  // ← Blocks entries fetch until collection loads
})
```

**Impact:** +300ms+ additive wait. Collection fetch must complete before entries fetch starts.

**Fix:** Fetch both in parallel. Entries endpoint should accept `collectionSlug` directly so it doesn't depend on the collection ID.

### P11. Missing staleTime on Most Queries (MEDIUM)

**Files:** All `api.ts` files except `assets/api.ts`

Global default is 10 seconds. Collections, tenants, and other reference data re-fetch aggressively on every route change.

| Data Type | Current staleTime | Recommended |
|-----------|-------------------|-------------|
| Collections list | 10s (default) | 5 minutes |
| Collection detail | 10s (default) | 5 minutes |
| Entries list | 10s (default) | 30 seconds |
| Tenant list | 10s (default) | 10 minutes |
| Version history | 10s (default) | 5 minutes |
| Semantic search | 15s | OK |

**Fix:** Set explicit `staleTime` per query based on data volatility.

### P12. No Virtualization for Large Tables (MEDIUM)

**File:** `apps/admin/src/components/data-table/data-table.tsx:173-200`

Tables render all visible rows in DOM without virtualization. Current page size of 20 mitigates this, but performance degrades with complex cell renderers and many columns.

**Fix:** Add `@tanstack/react-virtual` for tables that could exceed 50 rows.

### P13. Asset Thumbnails Missing Lazy Loading (MEDIUM)

**Files:** `apps/admin/src/features/assets/asset-picker.tsx`, `media-manager.tsx`

All asset preview images load eagerly. A grid of 50+ thumbnails triggers 50+ concurrent image requests.

**Fix:** Add `loading="lazy"` attribute to `<img>` tags, or use Intersection Observer.

### P14. Entry Form Re-renders on Every Keystroke (MEDIUM)

**File:** `apps/admin/src/features/entries/components/entry-form.tsx:77-111`

```typescript
const data = watch('data')  // ← Triggers re-render on every field change
useEffect(() => {
  // Slug auto-generation
}, [data, mode, currentSlug, setValue, collection.fields, collection.defaultLocale])
```

`watch('data')` causes full component re-render on every keystroke. Dependency array includes non-memoized references (`setValue`, `collection.fields`).

**Fix:** Use `watch('data.title')` or `watch('data.name')` to narrow the subscription. Memoize `collection.fields`. Use `useWatch` with `control` for isolated re-renders.

### P15. Offline HTTP Queue Processes Sequentially (MEDIUM)

**File:** `apps/admin/src/features/sync/offline-http-queue.ts:77-116`

```typescript
for (const task of ordered) {  // ← Sequential, one at a time
  // execute, await, next
}
```

10 queued mutations = 10x latency.

**Fix:** Process with bounded concurrency (e.g., 5 at a time) using `Promise.all` on chunks.

### P16. Sidebar Filter Not Debounced (LOW)

**File:** `apps/admin/src/components/layout/app-sidebar.tsx:40-54`

Collection filter is memoized but triggers on every keystroke without debounce.

**Fix:** Add 200-300ms debounce on the filter input.

### P17. localStorage Read on Every Call (LOW)

**File:** `apps/admin/src/lib/eden-client.ts:54-59`

`getCurrentTenantSlug()` hits `localStorage.getItem()` synchronously on every API call.

**Fix:** Cache in a module-level variable; update on tenant switch events.

### P18. Redundant Query Invalidation (LOW)

**Files:** Multiple `api.ts` mutation hooks

```typescript
onSuccess: () => {
  queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })    // Invalidates all lists
  queryClient.invalidateQueries({ queryKey: entriesKeys.list({...}) }) // Redundant — already covered
}
```

**Fix:** Remove redundant narrower invalidations when broader one already covers them.

---

## Performance Priority Execution Plan

### Perf Phase 1: Database Indexes (Highest ROI)

Fixes: P1

1. Add indexes to `user.email`, `session.userId`, `account.userId`
2. Add index to `tenant_users.userId`
3. Add composite index to `change_log(tenantScope, sequence)`
4. Add composite index to `webhooks(enabled, eventType)`
5. Generate and apply migration

### Perf Phase 2: Eliminate Request Waterfalls (High Impact)

Fixes: P2, P10

1. Fix duplicate collection lookups in public service (cache local variable)
2. Refactor entries page to fetch collection + entries in parallel
3. Consider entries endpoint accepting `collectionSlug` directly

### Perf Phase 3: Async Webhooks & Non-blocking I/O

Fixes: P3

1. Replace `await Promise.allSettled()` in event bus with `ctx.waitUntil()`
2. Ensure webhook delivery doesn't block command responses

### Perf Phase 4: Query Optimization

Fixes: P4, P5, P6, P7, P8, P9

1. Add `fieldName` filter to `findBySourceEntry()` SQL query
2. Cache parsed snapshot keys in invalidation service
3. Refactor slug conflict detection to single query
4. Batch asset deletion with `WHERE id IN (...)`
5. Fix O(n^2) dedup in semantic search
6. Batch asset variant inserts

### Perf Phase 5: Frontend Data Fetching

Fixes: P11, P14, P15, P18

1. Set explicit `staleTime` per query type (collections: 5min, entries: 30s, tenants: 10min)
2. Narrow `watch()` in entry form to specific fields
3. Add bounded concurrency to offline HTTP queue
4. Remove redundant query invalidations

### Perf Phase 6: UI Rendering

Fixes: P12, P13, P16, P17

1. Add `loading="lazy"` to asset thumbnails
2. Add debounce to sidebar collection filter
3. Cache `getCurrentTenantSlug()` in module variable
4. Evaluate `@tanstack/react-virtual` for data tables (if page size increases)
