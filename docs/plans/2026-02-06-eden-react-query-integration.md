# Eden Treaty + React Query Integration (apps/admin ↔ apps/api) Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace the Axios-based admin transport with a typed Eden client backed by `apps/api` route types, while keeping TanStack React Query hooks and tenant-aware routing behavior.

**Architecture:** Extract a reusable Elysia app builder/type from `apps/api`, expose that contract for type-only consumption, and create an Eden Treaty client in `apps/admin` with request wrappers for query/mutation hooks. Migrate API modules in slices (pilot first, then full migration) while preserving existing query keys, caching behavior, and tenant path rewriting.

**Tech Stack:** Elysia 1.4.x, `@elysiajs/eden`, TanStack React Query v5, TanStack Router, Bun workspaces, TypeScript strict mode.

## References

- Eden overview: https://elysiajs.com/eden/overview
- Eden Treaty overview (dynamic path syntax): https://elysiajs.com/eden/treaty/overview

### Task 1: Expose a stable API contract type from `apps/api`

**Files:**
- Create: `apps/api/src/app.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/package.json`
- Test: `apps/api/src/app.contract.test.ts`

**Step 1: Write the failing contract test**

```ts
// apps/api/src/app.contract.test.ts
import { describe, expect, it } from 'bun:test'
import { createApp } from './app'

describe('API contract export', () => {
  it('builds an app instance that serves /api/health', async () => {
    const app = createApp()
    const response = await app.handle(new Request('http://localhost/api/health'))
    expect(response.status).toBe(200)
  })
})
```

**Step 2: Run test to verify it fails**

Run: `bun run --filter api test apps/api/src/app.contract.test.ts`
Expected: FAIL because `createApp`/`app.ts` does not exist.

**Step 3: Write minimal implementation**

- Move current app construction chain from `apps/api/src/main.ts` into `createApp()` inside `apps/api/src/app.ts`.
- Export both:
  - `export const createApp = () => new Elysia(...).use(...).compile()`
  - `export type App = ReturnType<typeof createApp>`
- Keep worker exports (`PublishScheduler`, `queue`) in `main.ts`.
- In `main.ts`, replace inline app creation with `const app = createApp(); export default app`.
- Add package export path in `apps/api/package.json`:
  - `"exports": { ".": "./src/main.ts", "./contract": "./src/app.ts" }`

**Step 4: Run test to verify it passes**

Run: `bun run --filter api test apps/api/src/app.contract.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/app.ts apps/api/src/main.ts apps/api/src/app.contract.test.ts apps/api/package.json
git commit -m "refactor(api): expose typed app contract for eden client"
```

### Task 2: Introduce Eden client infrastructure in `apps/admin`

**Files:**
- Modify: `apps/admin/package.json`
- Modify: `apps/admin/tsconfig.app.json`
- Create: `apps/admin/src/lib/eden-client.ts`
- Create: `apps/admin/src/lib/api-error.ts`
- Create: `apps/admin/src/lib/tenant-path.ts`
- Test: `apps/admin/src/lib/tenant-path.test.ts`
- Test: `apps/admin/src/lib/eden-client.test.ts`

**Step 1: Write failing tests for tenant path and response normalization**

```ts
// tenant-path.test.ts
expect(prefixTenantPath('/admin/collections', 'acme')).toBe('/tenants/acme/admin/collections')
expect(prefixTenantPath('/admin/tenants', 'acme')).toBe('/admin/tenants')

// eden-client.test.ts
const result = normalizeEdenResponse({ data: { id: '1' }, error: null })
expect(result).toEqual({ id: '1' })
```

**Step 2: Run tests to verify failure**

Run: `bun run --filter admin test apps/admin/src/lib/tenant-path.test.ts apps/admin/src/lib/eden-client.test.ts`
Expected: FAIL because helper files do not exist.

**Step 3: Add Eden client + helpers**

- Add dependency in `apps/admin/package.json`:
  - `"@elysiajs/eden": "^1.4.x"`
  - workspace type-only dependency on API package, e.g. `"edgecms-api": "workspace:*"`.
- Add TS path for type import in `apps/admin/tsconfig.app.json` if needed:
  - `"edgecms-api/contract": ["../api/src/app.ts"]`
- Implement `tenant-path.ts` with pure function:
  - Prefix only `/admin/*` except `/admin/tenants*`.
- Implement `api-error.ts` with a normalized `ApiClientError` shape that is transport-agnostic (status/code/message/body).
- Implement `eden-client.ts`:
  - `import { treaty } from '@elysiajs/eden'`
  - `import type { App } from 'edgecms-api/contract'`
  - `const eden = treaty<App>('/api', { fetch: (input, init) => fetch(input, { ...init, credentials: 'include' }) })`
  - Add thin wrappers `edenGet`, `edenPost`, `edenPut`, `edenDelete` that:
    - apply `prefixTenantPath`
    - call Eden routes
    - unwrap `{ data, error }`
    - throw `ApiClientError` on `error`
- Keep Axios client file untouched in this task to allow incremental migration.

**Step 4: Run tests to verify pass**

Run: `bun run --filter admin test apps/admin/src/lib/tenant-path.test.ts apps/admin/src/lib/eden-client.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/admin/package.json apps/admin/tsconfig.app.json apps/admin/src/lib/tenant-path.ts apps/admin/src/lib/api-error.ts apps/admin/src/lib/eden-client.ts apps/admin/src/lib/tenant-path.test.ts apps/admin/src/lib/eden-client.test.ts
git commit -m "feat(admin): add eden treaty client foundation with tenant-aware routing"
```

### Task 3: Pilot-migrate one vertical slice to Eden + React Query

**Files:**
- Modify: `apps/admin/src/features/tenants/api.ts`
- Modify: `apps/admin/src/features/collections/api/collections-api.ts`
- Test: `apps/admin/src/features/tenants/tenants.test.tsx`
- Test: `apps/admin/src/features/collections/collections.test.tsx`

**Step 1: Write/adjust failing feature tests for transport behavior parity**

- Assert hooks still:
  - return same payload shapes
  - invalidate same query keys
  - preserve tenant-route prefix behavior.
- Replace Axios mocks with Eden wrapper mocks (`edenGet`, `edenPost`, etc.).

**Step 2: Run targeted tests to verify failure**

Run: `bun run --filter admin test apps/admin/src/features/tenants/tenants.test.tsx apps/admin/src/features/collections/collections.test.tsx`
Expected: FAIL due to old Axios mocking assumptions.

**Step 3: Implement pilot migration**

- In both feature files, replace `apiClient.*` usage with Eden wrappers.
- Preserve all existing React Query `queryKey` factories and invalidation logic.
- Keep public TypeScript types unchanged to avoid downstream UI churn.

**Step 4: Run tests to verify pass**

Run: `bun run --filter admin test apps/admin/src/features/tenants/tenants.test.tsx apps/admin/src/features/collections/collections.test.tsx`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/admin/src/features/tenants/api.ts apps/admin/src/features/collections/api/collections-api.ts apps/admin/src/features/tenants/tenants.test.tsx apps/admin/src/features/collections/collections.test.tsx
git commit -m "refactor(admin): migrate tenants and collections hooks to eden"
```

### Task 4: Migrate remaining API modules and remove Axios coupling

**Files:**
- Modify: `apps/admin/src/features/entries/api/entries-api.ts`
- Modify: `apps/admin/src/features/entries/api/relations-api.ts`
- Modify: `apps/admin/src/features/versioning/api.ts`
- Modify: `apps/admin/src/features/webhooks/api.ts`
- Modify: `apps/admin/src/features/ai/api.ts`
- Modify: `apps/admin/src/features/ai/api/ai-api.ts`
- Modify: `apps/admin/src/features/sync/sync-engine.ts`
- Modify: `apps/admin/src/features/commands/use-execute-command.ts`
- Modify: `apps/admin/src/main.tsx`
- Delete: `apps/admin/src/lib/api-client.ts`
- Modify: `apps/admin/package.json`
- Test: transport-adjacent tests under `apps/admin/src/features/**/*.test.ts*`

**Step 1: Update tests to fail on remaining Axios references**

- Convert all `vi.mock('@/lib/api-client', ...)` usages to mock `@/lib/eden-client` wrapper exports.
- Add a grep gate test script or CI check that fails if `axios` or `@/lib/api-client` imports remain in `apps/admin/src`.

**Step 2: Run tests/checks to verify failure first**

Run: `rg -n "@/lib/api-client|from 'axios'" apps/admin/src`
Expected: matches still present.

Run: `bun run --filter admin test`
Expected: FAIL until mocks/imports are migrated.

**Step 3: Implement full migration + global error handler update**

- Migrate all feature modules to Eden wrappers.
- In `apps/admin/src/main.tsx`, replace Axios-specific error handling with transport-agnostic `ApiClientError` checks.
- Remove Axios from `apps/admin/package.json` once no references remain.
- Delete `apps/admin/src/lib/api-client.ts` after consumers are fully switched.

**Step 4: Run full admin verification**

Run: `bun run --filter admin lint`
Expected: PASS.

Run: `bun run --filter admin test`
Expected: PASS.

Run: `bun run --filter admin build`
Expected: PASS.

Run: `rg -n "@/lib/api-client|from 'axios'" apps/admin/src`
Expected: no output.

**Step 5: Commit**

```bash
git add apps/admin/src/features apps/admin/src/lib apps/admin/src/main.tsx apps/admin/package.json
git rm apps/admin/src/lib/api-client.ts
git commit -m "refactor(admin): complete eden migration and remove axios transport"
```

### Task 5: End-to-end contract verification between apps

**Files:**
- Create: `apps/admin/src/lib/eden-contract.test.ts`
- Modify: `README.md`

**Step 1: Write failing contract smoke test**

```ts
// eden-contract.test.ts
import { eden } from './eden-client'

describe('eden contract', () => {
  it('has typed admin collections endpoint', () => {
    // compile-time assertion style test
    expectTypeOf(eden.admin.collections.get).toBeFunction()
  })
})
```

**Step 2: Run test/typecheck to verify fail first (if contract path/export is broken)**

Run: `bun run --filter admin test apps/admin/src/lib/eden-contract.test.ts`
Expected: FAIL if API contract is not properly exported/imported.

Run: `bun run --filter admin typecheck`
Expected: FAIL if cross-workspace type resolution is broken.

**Step 3: Fix any contract wiring issues and document local dev flow**

- Ensure admin can resolve API contract type path in both editor and CI.
- Update `README.md` with new architecture notes:
  - Eden Treaty client location
  - tenant path behavior
  - how to regenerate/validate contract changes.

**Step 4: Run monorepo verification**

Run: `bun run typecheck`
Expected: PASS.

Run: `bun run test:api && bun run test:admin`
Expected: PASS.

Run: `bun run build`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/admin/src/lib/eden-contract.test.ts README.md
git commit -m "test(docs): verify eden contract wiring and document workflow"
```

## Rollout Notes

- Keep migration incremental to avoid large blast radius.
- Do not change React Query cache keys during transport migration.
- Prefer one domain per commit after foundational setup for easy rollback.
- If any feature cannot be expressed cleanly via Treaty chain syntax, use `edenFetch<App>` only for that path and keep wrapper API unchanged.
