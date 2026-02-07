# Admin/API Quality Remediation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Restore build and runtime reliability while improving performance, structure, and consistency across `apps/admin` and `apps/api`.

**Architecture:** Fix blocking correctness issues first (app startup, broken routes, contract mismatches), then remove performance bottlenecks in read/sync paths, then enforce consistency with shared contracts and CI gates. Keep behavior stable by driving each change with targeted tests.

**Tech Stack:** Bun, TypeScript, React + TanStack Router/Query, Elysia, Drizzle ORM (D1), Cloudflare Workers/KV/DO.

### Task 1: Unblock API startup (versioning route conflict)

**Files:**
- Modify: `apps/api/src/versioning/versioning.controller.ts`
- Test: `apps/api/src/main.test.ts`

**Step 1: Write failing integration test assertion for API boot route table**
- Add/assert `import('@/main')` compiles without route-registration error.

**Step 2: Run test to confirm failure**
- Run: `cd apps/api && bun test src/main.test.ts`
- Expected: fail due parameter-name conflict.

**Step 3: Implement minimal fix**
- Normalize parameter names at shared segment (e.g. use `:versionId` path segment consistently and move diff IDs to query params or nested fixed segments).

**Step 4: Re-run focused tests**
- Run: `cd apps/api && bun test src/main.test.ts src/versioning/versioning.service.test.ts`
- Expected: pass.

**Step 5: Commit**
- `git add apps/api/src/versioning/versioning.controller.ts apps/api/src/main.test.ts`
- `git commit -m "fix(api): resolve versioning route registration conflict"`

### Task 2: Fix broken admin navigation and scheduling page typing/runtime

**Files:**
- Modify: `apps/admin/src/features/ai/components/command-palette.tsx`
- Modify: `apps/admin/src/features/scheduling/pages/overview.tsx`
- Modify: `apps/admin/src/features/collections/api/collections-api.ts` (if query params are required)
- Test: `apps/admin/src/features/ai/command-palette.test.tsx`
- Test: `apps/admin/src/features/scheduling/scheduling.test.tsx`

**Step 1: Add tests for valid route targets and scheduling data rendering**
- Cover `Go to Entries` and `Create Collection` actions.
- Cover collections filter list rendering in scheduling overview.

**Step 2: Run focused tests to confirm failure**
- `cd apps/admin && bun test src/features/ai/command-palette.test.tsx src/features/scheduling/scheduling.test.tsx`

**Step 3: Implement fix**
- Replace invalid route targets (`/entries`, `/collections/new`) with existing routes.
- Remove invalid `useCollections({ perPage })` call or extend hook signature safely.
- Fix collection response shape usage (`CollectionDefinition[]` vs envelope).

**Step 4: Re-run tests + typecheck**
- `cd apps/admin && bun test src/features/ai/command-palette.test.tsx src/features/scheduling/scheduling.test.tsx`
- `cd apps/admin && bun run typecheck`

**Step 5: Commit**
- `git add apps/admin/src/features/ai/components/command-palette.tsx apps/admin/src/features/scheduling/pages/overview.tsx apps/admin/src/features/collections/api/collections-api.ts`
- `git commit -m "fix(admin): repair command palette routes and scheduling data flow"`

### Task 3: Align command contracts across admin and API

**Files:**
- Modify: `apps/admin/src/features/commands/use-execute-command.ts`
- Modify: `apps/api/src/shared/schemas/commands.ts`
- Modify: `apps/api/src/ai/ai.service.ts`
- Test: `apps/admin/src/features/commands/use-execute-command.test.tsx`
- Test: `apps/api/src/ai/ai.service.test.ts`

**Step 1: Add/adjust tests for command statuses and AI tool schema compatibility**
- Ensure statuses include `failed` and `dry_run`.
- Ensure AI tool wiring matches current `ai` SDK tool contract.

**Step 2: Implement contract fixes**
- Update admin command result typing.
- Update AI tool object typing/shape (`inputSchema` vs deprecated field usage).
- Fix conflicting transaction comments/docs to match real non-atomic behavior.

**Step 3: Verify**
- `cd apps/admin && bun run typecheck`
- `cd apps/api && bun run typecheck`
- `cd apps/api && bun test src/ai/ai.service.test.ts`

**Step 4: Commit**
- `git add apps/admin/src/features/commands/use-execute-command.ts apps/api/src/shared/schemas/commands.ts apps/api/src/ai/ai.service.ts`
- `git commit -m "fix(contract): align command status and AI tool definitions"`

### Task 4: Correct public API pagination + cache efficiency

**Files:**
- Modify: `apps/api/src/public/public.controller.ts`
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Test: `apps/api/src/public/public.controller.test.ts`
- Test: `apps/api/src/cache/snapshot.service.test.ts`

**Step 1: Add failing tests for list pagination semantics**
- Different `page/perPage` requests should return different slices.

**Step 2: Implement pagination-aware snapshot generation**
- Pass pagination args into `generateListSnapshot` and query repository accordingly.
- Avoid duplicate collection lookups/TTL computations per request.
- Add sane upper bounds and validation for `page/perPage`.

**Step 3: Verify**
- `cd apps/api && bun test src/public/public.controller.test.ts src/cache/snapshot.service.test.ts`

**Step 4: Commit**
- `git add apps/api/src/public/public.controller.ts apps/api/src/cache/snapshot.service.ts`
- `git commit -m "perf(api): implement real list pagination and reduce cache-path query overhead"`

### Task 5: Make optimistic concurrency atomic

**Files:**
- Modify: `apps/api/src/entries/entries.repository.ts`
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Modify: `apps/api/src/entries/entries.service.ts`
- Test: `apps/api/src/commands/handlers/entry-handlers.test.ts`
- Test: `apps/api/src/entries/entries.service.test.ts`

**Step 1: Add failing tests for concurrent update race behavior**
- Expect update to fail when DB row version no longer matches optimisticVersion.

**Step 2: Implement compare-and-swap update path**
- Add repository update method with `where(id AND version=expected)`.
- Use it in command handler flow.
- Return `VERSION_CONFLICT` on zero rows affected.

**Step 3: Verify**
- `cd apps/api && bun test src/commands/handlers/entry-handlers.test.ts src/entries/entries.service.test.ts`

**Step 4: Commit**
- `git add apps/api/src/entries/entries.repository.ts apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/entries/entries.service.ts`
- `git commit -m "fix(api): enforce atomic optimistic concurrency"`

### Task 6: Remove N+1 hotspots in relation/webhook pipelines

**Files:**
- Modify: `apps/api/src/relations/relations.resolver.ts`
- Modify: `apps/api/src/entries/entries.repository.ts` (batch fetch method)
- Modify: `apps/api/src/webhooks/queue-producer.ts`
- Test: `apps/api/src/relations/relations.resolver.test.ts`
- Test: `apps/api/src/webhooks/queue-producer.test.ts`

**Step 1: Add query-count/perf-oriented tests (or deterministic mocks)**
- Ensure batch entry fetching uses one DB query per set.
- Ensure webhook selection avoids loading all enabled hooks for every event.

**Step 2: Implement batching/index-friendly queries**
- Add `findByIds` repository method (`IN` query).
- Replace per-ID lookups in resolver.
- Introduce event-subscription lookup strategy (normalized join table or cached map).

**Step 3: Verify**
- `cd apps/api && bun test src/relations/relations.resolver.test.ts src/webhooks/queue-producer.test.ts`

**Step 4: Commit**
- `git add apps/api/src/relations/relations.resolver.ts apps/api/src/entries/entries.repository.ts apps/api/src/webhooks/queue-producer.ts`
- `git commit -m "perf(api): remove relation and webhook N+1 query patterns"`

### Task 7: Enforce tenant isolation boundaries

**Files:**
- Modify: `apps/api/src/tenants/tenant-context.ts`
- Modify: `apps/api/src/commands/commands.controller.ts`
- Modify: `apps/api/src/database/schema/*.ts` (tenant scoping strategy)
- Modify: `apps/api/src/webhooks/*.ts`
- Test: `apps/api/src/tenants/tenant-integration.test.ts`
- Test: `apps/api/src/cache/tenant-isolation.test.ts`

**Step 1: Choose isolation model and codify it**
- Option A: true per-tenant bindings.
- Option B: shared DB + `tenantId` on mutable domain tables.

**Step 2: Implement minimum safe boundary**
- Ensure tenant-scoped routes cannot read/write global tenant data.
- Ensure webhook producer/consumer and sync channels are tenant-scoped end-to-end.

**Step 3: Verify isolation**
- `cd apps/api && bun test src/tenants/tenant-integration.test.ts src/cache/tenant-isolation.test.ts`

**Step 4: Commit**
- `git add apps/api/src/tenants apps/api/src/webhooks apps/api/src/database/schema`
- `git commit -m "feat(api): enforce tenant isolation in runtime bindings and data access"`

### Task 8: Restore CI consistency gates

**Files:**
- Modify: `package.json`
- Modify: `apps/admin/src/**` (lint/type fixes)
- Modify: `apps/api/src/**` (lint/type fixes)

**Step 1: Fix broken workspace scripts**
- Use real package names in root `--filter` scripts.

**Step 2: Burn down lint/type errors in source first, then tests**
- Keep API/admin app typecheck green.
- Keep lint diagnostics under fail threshold.

**Step 3: Verify full quality gates**
- `bun run lint`
- `bun run typecheck`
- `cd apps/admin && bun test`
- `cd apps/api && bun test`

**Step 4: Commit**
- `git add package.json apps/admin apps/api`
- `git commit -m "chore: restore monorepo quality gates and script reliability"`

