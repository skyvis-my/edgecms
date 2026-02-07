# PRD-to-Codebase Alignment and Test Hardening Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Align the current EdgeCMS implementation with `PRD.md` while restoring a green baseline and adding comprehensive automated tests for every critical PRD behavior.

**Architecture:** Execute in strict dependency order: first stabilize the repository (merge-artifact cleanup + green typecheck), then fix core correctness paths (sync conflicts, public visibility, cache/TTL), then implement missing PRD capabilities (asset pipeline parity, AI execution/routing, auth/RBAC, plugins, observability). Every task is test-first and should land in small, reviewable commits.

**Tech Stack:** Cloudflare Workers, ElysiaJS, Drizzle ORM (D1), KV, R2, Durable Objects, React + Vite, TanStack Query, Dexie, ArkType, Bun test.

## Current Delta Summary (as of 2026-02-07)

1. Repository currently fails typecheck due to unresolved merge conflict markers across API + admin files.
2. Sync conflict contract is inconsistent between backend and frontend conflict resolver.
3. Snapshot/public visibility code is partially conflicted and not in a reliable state.
4. Asset pipeline is only partially implemented vs PRD (upload contract, variant generation, metadata shape, negotiation behavior).
5. AI command flows are partially implemented; admin command palette execution is still TODO.
6. Auth/RBAC differs from PRD expectations (Entra/JWT role enforcement strategy).
7. Plugin system exists as a registry but is not wired into execution paths.
8. Observability is currently in-memory counters only.
9. Migration/schema hygiene has drift (duplicate migrations + duplicate schema export).

---

### Task 0: Baseline Recovery and Guardrails (P0)

**Files:**
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Modify: `apps/api/src/commands/engine.test.ts`
- Modify: `apps/api/src/ai/ai.service.test.ts`
- Modify: `apps/api/src/ai/router/model-router.test.ts`
- Modify: `apps/admin/src/features/sync/sync-engine.ts`
- Modify: `apps/admin/src/features/entries/components/field-renderer.tsx`
- Modify: `apps/admin/src/features/entries/components/entry-form.tsx`
- Create: `scripts/check-merge-markers.sh`
- Modify: root CI workflow file(s) where lint/typecheck runs (if present)
- Test: `apps/api/package.json` scripts and `apps/admin/package.json` scripts

**Step 1: Write failing guardrail test/check**

Create `scripts/check-merge-markers.sh`:
```bash
#!/usr/bin/env bash
set -euo pipefail
if rg -n "^(<<<<<<<|=======|>>>>>>>)" apps docs; then
  echo "Merge markers detected"
  exit 1
fi
```

**Step 2: Run checks to verify failure (current baseline)**

Run:
```bash
bash scripts/check-merge-markers.sh
bun run --filter edgecms-api typecheck
bun run --filter edgecms-admin typecheck
```
Expected: FAIL with merge marker errors.

**Step 3: Resolve all conflict blocks with deterministic behavior**

Implementation notes:
- Keep canonical server-state conflict payload path for sync.
- Keep request-time visibility semantics in snapshot/public code.
- Keep admin media field value shape aligned with asset picker contract.
- Remove duplicate imports and invalid branches introduced by conflict artifacts.

**Step 4: Re-run checks**

Run:
```bash
bash scripts/check-merge-markers.sh
bun run --filter edgecms-api typecheck
bun run --filter edgecms-admin typecheck
```
Expected: PASS.

**Step 5: Commit**

```bash
git add scripts/check-merge-markers.sh apps/api/src/cache/snapshot.service.ts apps/api/src/sync/sync.controller.ts apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/commands/engine.test.ts apps/api/src/ai/ai.service.test.ts apps/api/src/ai/router/model-router.test.ts apps/admin/src/features/sync/sync-engine.ts apps/admin/src/features/entries/components/field-renderer.tsx apps/admin/src/features/entries/components/entry-form.tsx
git commit -m "chore: resolve merge artifacts and enforce conflict-marker guardrail"
```

---

### Task 1: Sync Conflict Contract and Field-Level Merge Correctness (P0)

**Files:**
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/admin/src/features/sync/sync-engine.ts`
- Modify: `apps/admin/src/features/sync/components/conflict-resolver.tsx`
- Modify: `apps/admin/src/features/sync/local-db.ts` (if serverState type needs strengthening)
- Test: `apps/api/src/sync/sync.controller.test.ts`
- Test: `apps/api/src/commands/handlers/entry-handlers.test.ts`
- Test: `apps/admin/src/features/sync/sync-engine.test.ts`
- Test: `apps/admin/src/features/sync/queue-command.test.ts`

**Step 1: Write failing tests**

Add tests for:
- optimistic version mismatch returns `status: conflict` with canonical `serverState` (`entry`, `version`, `conflictingFields`);
- frontend maps server state into conflict resolver without shape loss;
- conflict resolver merge output preserves unchanged fields and applies user choices per-field.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/api/src/commands/handlers/entry-handlers.test.ts
bun test apps/admin/src/features/sync/sync-engine.test.ts
bun test apps/admin/src/features/sync/queue-command.test.ts
```
Expected: FAIL on current contract mismatch.

**Step 3: Implement minimal fix**

Implementation notes:
- standardize conflict payload in API once (do not branch shape by endpoint);
- ensure sync engine stores the same shape in Dexie `serverState`;
- ensure conflict resolver reads that canonical shape and derives comparable field maps safely.

**Step 4: Re-run tests**

Run the same commands; expected PASS.

**Step 5: Commit**

```bash
git add apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/sync/sync.controller.ts apps/admin/src/features/sync/sync-engine.ts apps/admin/src/features/sync/components/conflict-resolver.tsx apps/admin/src/features/sync/local-db.ts apps/api/src/sync/sync.controller.test.ts apps/api/src/commands/handlers/entry-handlers.test.ts apps/admin/src/features/sync/sync-engine.test.ts apps/admin/src/features/sync/queue-command.test.ts
git commit -m "fix(sync): unify conflict payload contract and field-merge behavior"
```

---

### Task 2: Public Visibility, Snapshot Generation, and Dynamic TTL Correctness (P0)

**Files:**
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Modify: `apps/api/src/entries/entries.repository.ts`
- Modify: `apps/api/src/scheduling/ttl.service.ts`
- Modify: `apps/api/src/cache/invalidation.service.ts` (if needed for collection tags)
- Test: `apps/api/src/cache/snapshot.service.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`
- Test: `apps/api/src/scheduling/ttl.service.test.ts`
- Test: `apps/api/src/cache/invalidation.service.test.ts`

**Step 1: Write failing tests**

Add tests for:
- `scheduled` entries included when `publishAt <= now` and `unpublishAt` still in future;
- `published` entries excluded after `unpublishAt <= now`;
- singleton endpoint follows same request-time visibility rules;
- TTL shrinks to nearest transition and stays within bounds [60, 3600];
- cache invalidation bumps the relevant collection+locale versions.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun test apps/api/src/scheduling/ttl.service.test.ts
bun test apps/api/src/cache/invalidation.service.test.ts
```
Expected: FAIL on at least one visibility/TTL invalidation edge case.

**Step 3: Implement minimal fix**

Implementation notes:
- rely on repository-level visibility predicate (`status`, `publishAt`, `unpublishAt`) across list/entry/singleton;
- keep editor lifecycle status for authoring semantics but not as sole public gate;
- ensure public cache headers and KV TTL share the same transition-aware logic.

**Step 4: Re-run tests**

Run same commands; expected PASS.

**Step 5: Commit**

```bash
git add apps/api/src/cache/snapshot.service.ts apps/api/src/public/public.controller.ts apps/api/src/entries/entries.repository.ts apps/api/src/scheduling/ttl.service.ts apps/api/src/cache/invalidation.service.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/public/public.controller.test.ts apps/api/src/scheduling/ttl.service.test.ts apps/api/src/cache/invalidation.service.test.ts
git commit -m "fix(public): enforce request-time publish windows and dynamic ttl correctness"
```

---

### Task 3: Asset Domain and Image Pipeline PRD Parity (P0)

**Files:**
- Modify: `apps/api/src/database/schema/assets.schema.ts`
- Modify: `apps/api/src/database/schema/index.ts`
- Modify/Create: `apps/api/drizzle/migrations/*` (single canonical next migration)
- Modify: `apps/api/src/assets/assets.repository.ts`
- Modify: `apps/api/src/assets/assets.service.ts`
- Modify: `apps/api/src/assets/assets.controller.ts`
- Modify: `apps/api/src/assets/image-pipeline.ts`
- Modify: `apps/api/src/assets/r2-keys.ts`
- Modify: `apps/admin/src/features/assets/api.ts`
- Modify/Create: admin upload UI (`apps/admin/src/features/assets/*`)
- Modify: `apps/admin/src/features/entries/components/field-renderer.tsx`
- Test: `apps/api/src/assets/assets.repository.test.ts`
- Test: `apps/api/src/assets/assets.service.test.ts`
- Test: `apps/api/src/assets/assets.controller.test.ts`
- Test: `apps/api/src/assets/image-pipeline.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts` (asset negotiation paths)
- Test: `apps/admin/src/features/entries/entry-create.test.tsx`
- Test: `apps/admin/src/features/entries/entry-edit.test.tsx`

**Step 1: Write failing tests**

Add tests for:
- multipart upload endpoint contract (`POST /api/admin/assets/upload`) and max-size enforcement;
- generation/persistence of `thumbnail/small/medium/large` WebP variants and optional AVIF variants;
- metadata persistence (`width`, `height`, `blurhash`, variant rows with bytes/format);
- public variant serving with explicit extension and accept negotiation fallback (AVIF > WebP > original);
- admin media field storing canonical `{ assetId, variant }` reference shape.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/assets/assets.repository.test.ts
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/assets/image-pipeline.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
```
Expected: FAIL on contract gaps.

**Step 3: Implement minimal fix**

Implementation notes:
- move upload to multipart ingestion and explicit binary path;
- introduce jsquash-backed variant pipeline abstraction with deterministic variant names;
- keep service fallback path for non-image files;
- align admin asset APIs and picker to new metadata shape.

**Step 4: Re-run tests and typecheck**

Run:
```bash
bun test apps/api/src/assets/assets.repository.test.ts
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/assets/image-pipeline.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
bun run --filter edgecms-api typecheck
bun run --filter edgecms-admin typecheck
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/database/schema/assets.schema.ts apps/api/src/database/schema/index.ts apps/api/drizzle/migrations apps/api/src/assets/assets.repository.ts apps/api/src/assets/assets.service.ts apps/api/src/assets/assets.controller.ts apps/api/src/assets/image-pipeline.ts apps/api/src/assets/r2-keys.ts apps/admin/src/features/assets/api.ts apps/admin/src/features/assets apps/admin/src/features/entries/components/field-renderer.tsx apps/api/src/assets/assets.repository.test.ts apps/api/src/assets/assets.service.test.ts apps/api/src/assets/assets.controller.test.ts apps/api/src/assets/image-pipeline.test.ts apps/api/src/public/public.controller.test.ts apps/admin/src/features/entries/entry-create.test.tsx apps/admin/src/features/entries/entry-edit.test.tsx
git commit -m "feat(assets): align upload pipeline and public delivery with PRD"
```

---

### Task 4: AI Command Routing and Admin AI Execution Integration (P1)

**Files:**
- Modify: `apps/api/src/ai/ai.service.ts`
- Modify: `apps/api/src/ai/router/model-router.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Modify: `apps/admin/src/features/ai/components/command-palette.tsx`
- Modify: `apps/admin/src/features/commands/use-execute-command.ts`
- Test: `apps/api/src/ai/ai.service.test.ts`
- Test: `apps/api/src/ai/router/model-router.test.ts`
- Test: `apps/api/src/ai/ai.controller.test.ts`
- Test: `apps/admin/src/features/ai/command-palette.test.tsx`
- Test: `apps/admin/src/features/commands/use-execute-command.test.tsx`

**Step 1: Write failing tests**

Add tests for:
- command routing tier selection based on generated command complexity;
- controller execution flow preserving authenticated actor IDs;
- command palette executing generated commands through existing command execution path (remove TODO behavior).

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/ai/ai.service.test.ts
bun test apps/api/src/ai/router/model-router.test.ts
bun test apps/api/src/ai/ai.controller.test.ts
bun test apps/admin/src/features/ai/command-palette.test.tsx
bun test apps/admin/src/features/commands/use-execute-command.test.tsx
```
Expected: FAIL where TODO/non-integrated paths remain.

**Step 3: Implement minimal fix**

Implementation notes:
- keep provider abstraction and AI Gateway support;
- route to nano/mid/heavy tier deterministically;
- wire admin command palette to execute command envelopes (dry-run confirmation flow first).

**Step 4: Re-run tests**

Run same commands; expected PASS.

**Step 5: Commit**

```bash
git add apps/api/src/ai/ai.service.ts apps/api/src/ai/router/model-router.ts apps/api/src/ai/ai.controller.ts apps/admin/src/features/ai/components/command-palette.tsx apps/admin/src/features/commands/use-execute-command.ts apps/api/src/ai/ai.service.test.ts apps/api/src/ai/router/model-router.test.ts apps/api/src/ai/ai.controller.test.ts apps/admin/src/features/ai/command-palette.test.tsx apps/admin/src/features/commands/use-execute-command.test.tsx
git commit -m "feat(ai): wire tiered command execution through api and admin flows"
```

---

### Task 5: Authentication and RBAC Alignment (P1)

**Files:**
- Modify: `apps/api/src/auth/auth.ts`
- Modify: `apps/api/src/auth/auth.middleware.ts`
- Modify: `apps/api/src/auth/rbac.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/app.ts`
- Modify: tenant auth path(s): `apps/api/src/tenants/tenant-context.ts`, `apps/api/src/tenants/tenant.middleware.ts`
- Modify: admin route guards in `apps/admin/src/routes/_authenticated/*` (tenant admin pages)
- Test: `apps/api/src/auth/auth.middleware.test.ts`
- Test: `apps/api/src/tenants/tenant.middleware.test.ts`
- Test: `apps/api/src/tenants/tenant-integration.test.ts`
- Test: `apps/admin/src/features/tenants/tenants.test.tsx`

**Step 1: Write failing tests**

Add tests for:
- RBAC denies admin mutations for unauthorized members without trusting `x-edge-role` headers;
- tenant admin pages/API require super-admin role;
- AI-triggered actions inherit same permission checks as manual commands.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/auth/auth.middleware.test.ts
bun test apps/api/src/tenants/tenant.middleware.test.ts
bun test apps/api/src/tenants/tenant-integration.test.ts
bun test apps/admin/src/features/tenants/tenants.test.tsx
```
Expected: FAIL on missing RBAC enforcement paths.

**Step 3: Implement minimal fix**

Implementation notes:
- transition authorization source-of-truth to session-backed claims/membership;
- keep CSRF + rate-limit middleware, but stop relying on caller-controlled role headers;
- if Entra auth is introduced, keep adapter boundary in `auth.ts` and isolate provider config.

**Step 4: Re-run tests**

Run same commands; expected PASS.

**Step 5: Commit**

```bash
git add apps/api/src/auth/auth.ts apps/api/src/auth/auth.middleware.ts apps/api/src/auth/rbac.ts apps/api/src/main.ts apps/api/src/app.ts apps/api/src/tenants/tenant-context.ts apps/api/src/tenants/tenant.middleware.ts apps/admin/src/routes/_authenticated apps/api/src/auth/auth.middleware.test.ts apps/api/src/tenants/tenant.middleware.test.ts apps/api/src/tenants/tenant-integration.test.ts apps/admin/src/features/tenants/tenants.test.tsx
git commit -m "fix(auth): enforce session-backed rbac across admin and ai mutations"
```

---

### Task 6: Plugin Runtime Integration (P1)

**Files:**
- Modify: `apps/api/src/plugins/plugin-hooks.ts`
- Modify: `apps/api/src/plugins/plugin-registry.ts`
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Optional Create: `apps/api/src/plugins/plugin-loader.ts`
- Test: `apps/api/src/plugins/plugin-registry.test.ts`
- Test: `apps/api/src/commands/engine.test.ts`
- Test: `apps/api/src/ai/ai.controller.test.ts`

**Step 1: Write failing tests**

Add tests for:
- `beforeCommand` and `afterCommand` hooks executing around command engine lifecycle;
- `beforeAiCommand` hook execution in AI endpoint before command generation/execution;
- plugin hook failure behavior (decide fail-open vs fail-closed, codify explicitly).

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/plugins/plugin-registry.test.ts
bun test apps/api/src/commands/engine.test.ts
bun test apps/api/src/ai/ai.controller.test.ts
```
Expected: FAIL until hooks are wired in execution path.

**Step 3: Implement minimal fix**

Implementation notes:
- keep registry lightweight and deterministic order;
- pass immutable context objects into hooks;
- record plugin failures in observability events.

**Step 4: Re-run tests**

Run same commands; expected PASS.

**Step 5: Commit**

```bash
git add apps/api/src/plugins/plugin-hooks.ts apps/api/src/plugins/plugin-registry.ts apps/api/src/commands/engine.ts apps/api/src/ai/ai.controller.ts apps/api/src/plugins/plugin-loader.ts apps/api/src/plugins/plugin-registry.test.ts apps/api/src/commands/engine.test.ts apps/api/src/ai/ai.controller.test.ts
git commit -m "feat(plugins): integrate plugin hooks into command and ai execution"
```

---

### Task 7: Observability and Traceability Coverage (P1)

**Files:**
- Modify: `apps/api/src/observability/metrics.ts`
- Create: `apps/api/src/observability/tracing.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Modify: `apps/api/src/scheduling/publish-scheduler.do.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Test: `apps/api/src/main.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`
- Test: `apps/api/src/scheduling/publish-scheduler.test.ts`
- Test: `apps/api/src/sync/sync.controller.test.ts`
- Test: `apps/api/src/ai/ai.controller.test.ts`

**Step 1: Write failing tests**

Add tests for:
- request ID propagation and structured logs on success/failure paths;
- cache hit/miss counters and scheduler alarm execution counters;
- sync push/pull and AI command metrics tagged by tenant/endpoint/status.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/main.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun test apps/api/src/scheduling/publish-scheduler.test.ts
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/api/src/ai/ai.controller.test.ts
```
Expected: FAIL where telemetry assertions do not yet exist.

**Step 3: Implement minimal fix**

Implementation notes:
- keep metrics backend pluggable (in-memory for tests, sink abstraction for production);
- standardize structured event shape for logs and metric labels;
- avoid blocking request path on telemetry failures.

**Step 4: Re-run tests**

Run same commands; expected PASS.

**Step 5: Commit**

```bash
git add apps/api/src/observability/metrics.ts apps/api/src/observability/tracing.ts apps/api/src/main.ts apps/api/src/public/public.controller.ts apps/api/src/scheduling/publish-scheduler.do.ts apps/api/src/sync/sync.controller.ts apps/api/src/ai/ai.controller.ts apps/api/src/main.test.ts apps/api/src/public/public.controller.test.ts apps/api/src/scheduling/publish-scheduler.test.ts apps/api/src/sync/sync.controller.test.ts apps/api/src/ai/ai.controller.test.ts
git commit -m "feat(observability): add request tracing and runtime metrics across core flows"
```

---

### Task 8: Migration Hygiene, Schema Cleanup, and Docs Alignment (P1)

**Files:**
- Modify: `apps/api/src/database/schema/index.ts`
- Modify/Delete/Create: `apps/api/drizzle/migrations/0009_*`
- Modify: `apps/api/drizzle/migrations/meta/_journal.json` and snapshot files (as generated)
- Modify: `README.md`
- Modify/Create: `docs/reviews/*` or `docs/plans/*` status note for PRD alignment
- Test: migration smoke command + full typecheck

**Step 1: Write failing checks**

Add/extend check that ensures:
- no duplicate migration sequence numbers;
- no duplicate schema exports in barrel files.

**Step 2: Run checks to verify failure**

Run:
```bash
ls -1 apps/api/drizzle/migrations | rg '^0009_'
bun run --filter edgecms-api typecheck
```
Expected: duplicate migration sequence detected.

**Step 3: Implement minimal fix**

Implementation notes:
- keep one canonical `0009` migration path;
- regenerate Drizzle metadata deterministically;
- update README tech-stack statements to match actual stack.

**Step 4: Re-run checks**

Run:
```bash
bun run --filter edgecms-api typecheck
bun run --filter edgecms-admin typecheck
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/database/schema/index.ts apps/api/drizzle/migrations apps/api/drizzle/migrations/meta README.md docs/reviews docs/plans
git commit -m "chore(db): clean migration lineage and align docs with implementation"
```

---

### Task 9: Final Verification Sweep (P0 Exit Gate)

**Files:**
- Modify: none (verification only)
- Test: entire repo

**Step 1: Run focused suites**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/api/src/ai/ai.service.test.ts
bun test apps/admin/src/features/sync/sync-engine.test.ts
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
bun test apps/admin/src/features/ai/command-palette.test.tsx
```
Expected: PASS.

**Step 2: Run workspace quality gates**

Run:
```bash
bash scripts/check-merge-markers.sh
bun run lint
bun run typecheck
bun run test
```
Expected: PASS (or explicitly documented known failures with issue links).

**Step 3: Commit (if any verification-only updates were needed)**

```bash
git add -A
git commit -m "test: finalize prd alignment verification" || true
```

---

## Comprehensive Test Matrix (Required Coverage)

1. **Repository health:** merge marker guard, API/admin typecheck, lint.
2. **Command engine correctness:** every command type success/failure path, dry-run diff behavior, transaction partial-failure semantics.
3. **Sync protocol:** pull cursor pagination, push batching/compaction, optimistic conflict payload shape, field-level merge replay.
4. **Public read model:** request-time publish window filtering, singleton visibility, localized flattening, relation population depth limits.
5. **Cache correctness:** tag extraction from all command payloads, collection/entry invalidation, dynamic TTL bounds and edge transitions.
6. **Scheduler DO:** queue ordering, alarm chaining, publish/unpublish execution at boundary times.
7. **Assets pipeline:** multipart upload validation, variant generation, metadata persistence, R2 key layout, format negotiation.
8. **AI path:** context-pack hydration, model-tier routing, ArkType tool validation failures, dry-run vs execute behavior.
9. **Security:** CSRF requirements, rate-limit behavior, RBAC mutation guards, tenant admin authorization paths.
10. **Plugin runtime:** hook ordering, immutability, failure behavior, invocation in command and AI flows.
11. **Observability:** request IDs, structured logs, metric increments for cache/sync/scheduler/AI.
12. **Tenant isolation:** tenant-prefixed route behavior and cache/version namespace partitioning.

## Exit Criteria

1. No merge markers anywhere in repo.
2. API and admin typecheck pass.
3. All P0/P1 targeted tests above pass.
4. Full workspace `bun run test` is green, or remaining failures are pre-existing and documented with explicit issue references.
5. PRD gap summary updated with resolved vs deferred items.

