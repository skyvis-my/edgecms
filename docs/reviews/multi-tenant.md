# Code Review: Multi-Tenant

**Reviewer:** Platform_Review Agent
**Date:** 2026-02-07
**PRD Sections:** S5.3 Multi-Tenant Routing (CLAUDE.md)
**Files Reviewed:** 26 (10 backend + 16 frontend)

## PRD Compliance

| PRD Requirement | Status | Notes |
|---|---|---|
| Global admin routes at /api/admin/... | Implemented | tenantsController registered at `/admin/tenants` in main.ts (fixed in backend review) |
| Tenant-scoped routes at /api/tenants/:tenantSlug/... | Implemented | Tenant middleware resolves slug from URL params and attaches tenant context |
| Tenant middleware resolves slug to context | Implemented | `resolveTenantMiddleware` looks up tenant by slug via repository; falls back to static Worker bindings for all tenants (placeholder) |
| API client tenant prefix interceptor | Implemented | Axios request interceptor now delegates to shared `prefixTenantPath()` utility; removes duplicate logic |
| Tenant switcher in header/sidebar | Implemented | TenantSwitcher component in sidebar header; lists all tenants via dropdown, updates localStorage, reloads page on switch |
| Tenant management admin pages | Implemented | Full CRUD: list, create, edit pages with user management; routes under `/_authenticated/admin/tenants/` |

## Findings

### Critical (Must Fix)

None found in frontend code. No XSS risks (no `dangerouslySetInnerHTML` or `innerHTML` usage). No hardcoded secrets or credentials.

**From Backend Review (Task 1.1):**
- Provisioning service imported Node.js `fs` module (incompatible with Cloudflare Workers) -- FIXED
- tenantsController was not registered in main.ts -- FIXED

### Important (Should Fix)

1. **No RBAC on admin tenant routes (backend + frontend):** Any authenticated user can access `/admin/tenants` management pages and API endpoints. There is no super-admin role check. The `verifyTenantMembership()` function exists in the backend but is never called. Frontend routes are protected by authentication only (session check in `_authenticated/route.tsx`), not by role. This is a significant authorization gap.

2. **Duplicate `getCurrentTenantSlug()` function (frontend):** The same localStorage read was duplicated in three files: `features/tenants/api.ts`, `lib/api-client.ts`, and `lib/eden-client.ts`. This creates maintenance risk where implementations could diverge. -- FIXED: `api-client.ts` now imports from `features/tenants/api.ts` and delegates to `prefixTenantPath()`.

3. **API client interceptor duplicated tenant prefix logic (frontend):** The Axios interceptor in `api-client.ts` reimplemented the same `/admin/tenants` exclusion logic that exists in `tenant-path.ts`. -- FIXED: Interceptor now calls `prefixTenantPath()` directly.

4. **Imprecise tenant management route exclusion (frontend):** The condition `!url.startsWith('/admin/tenants')` would incorrectly skip prefixing for hypothetical routes like `/admin/tenants-settings`. -- FIXED: Now uses exact match `path === '/admin/tenants'` OR prefix match `path.startsWith('/admin/tenants/')`.

5. **Tenant test file broken by localStorage mock (frontend):** `tenants.test.tsx` attempted to replace `window.localStorage` via `Object.defineProperty`, which fails in Bun's `--dom` mode where a real localStorage is already available. Also imported `vi` from `bun:test` (Vitest API, not Bun). -- FIXED: Tests now use the real `localStorage` with `localStorage.clear()` in `beforeEach`.

6. **`resolveTenantBindings()` is a placeholder (backend):** All tenants share the same static Worker bindings (DB, KV, R2). True tenant isolation requires per-tenant binding resolution, which is not yet implemented. Documented as a known limitation.

### Minor (Nice to Fix)

7. **`useCurrentTenantSlug` hook is unused:** Wraps a synchronous `localStorage.getItem()` in React Query with `staleTime: POSITIVE_INFINITY`. This is an anti-pattern -- localStorage reads are synchronous and do not benefit from async caching. The hook is defined but never imported anywhere in the codebase.

8. **Tenant slug not validated in `useTenant` hook parameter:** The `useTenant(slug: string)` hook passes the slug directly into a URL template literal without sanitization. While the slug is validated on the form with a regex (`/^[a-z0-9-]+$/`), the hook itself accepts any string. Low risk since it is a same-origin API call, but worth noting for defense-in-depth.

9. **Import ordering inconsistencies (frontend):** Several tenant files had unsorted imports per Oxlint rules. -- FIXED via `oxlint check --write`.

## Fixes Applied

### Backend (from Task 1.1)
1. Rewrote provisioning service to remove Node.js `fs` imports (Cloudflare Workers compatibility)
2. Registered tenantsController in `main.ts`
3. Fixed stub users endpoint return type
4. Fixed R2 bucket creation HTTP method
5. Tightened status validation to only accept `active` | `suspended`
6. Added deprovision cleanup logic
7. Added 42 new backend tests

### Frontend (this review)
1. **`api-client.ts`:** Removed duplicate `getCurrentTenantSlug()` function; now imports from `@/features/tenants/api`. Replaced inline tenant prefix logic with `prefixTenantPath()` from `tenant-path.ts`.
2. **`tenant-path.ts`:** Fixed imprecise `/admin/tenants` exclusion to use exact match + prefix match instead of `startsWith('/admin/tenants')`. Added JSDoc comment.
3. **`tenants.test.tsx`:** Removed broken `Object.defineProperty(window, 'localStorage', ...)` mock; now uses real `localStorage` with proper cleanup. Removed unused `vi` import.
4. **All tenant files:** Applied Oxlint auto-fix for import sorting and formatting.
5. **New test file `api-client.test.ts`:** Added 3 integration tests for the Axios tenant interceptor (no tenant, with tenant, tenant management exclusion).
6. **Expanded `tenant-path.test.ts`:** Added 11 new test cases covering nested routes, exact match edge case, non-admin routes, public routes, empty string slug.

## New Tests Added

| File | Tests | Description |
|---|---|---|
| `apps/admin/src/lib/api-client.test.ts` | 3 | Axios interceptor integration: no tenant prefix, tenant prefix applied, tenant management excluded |
| `apps/admin/src/lib/tenant-path.test.ts` | 11 (expanded from 2) | Comprehensive `prefixTenantPath` coverage: nested routes, exact vs prefix match, edge cases |
| `apps/admin/src/features/tenants/tenants.test.tsx` | 13 (fixed) | localStorage operations, API routing logic, slug generation, type shapes |

## Test Results

- **Backend tenant tests:** 79/79 passing
- **Frontend tenant tests:** 27/27 passing (across 4 test files)
- **Frontend layout tests:** 38/38 passing (including authenticated-layout tests)
- **Lint (tenant files):** Pass (15 files checked, 0 errors)
- **TypeScript:** Pass (0 errors)

Note: The full frontend test suite has 20+ failures in unrelated features (AI chat panel infinite re-render loop, scheduling pointer-events issue). These pre-existing failures are not related to multi-tenant code.

## Remaining Concerns

1. **No RBAC enforcement on admin tenant routes:** Any authenticated user can manage tenants via both API and UI. A super-admin role check should be added to the `_authenticated/admin/` route layout (frontend) and to the `tenantsController` routes (backend). The `verifyTenantMembership()` function exists but is never invoked.

2. **`resolveTenantBindings()` falls back to static Worker bindings:** All tenants currently share the same D1 database, KV namespace, and R2 bucket. True multi-tenant data isolation requires per-tenant binding resolution via Cloudflare API or configuration.

3. **`useCurrentTenantSlug` hook is dead code:** Should be removed or replaced with a simpler synchronous helper to avoid misleading future developers.

4. **No tenant slug input sanitization in hooks:** While form validation exists, the `useTenant(slug)` hook does not validate the slug parameter before interpolating it into the API URL. Consider adding a regex guard.

5. **Pre-existing test failures:** 20+ tests in AI and scheduling features fail with "Maximum update depth exceeded" and "pointer-events: none" errors. These should be addressed in their respective feature reviews.
