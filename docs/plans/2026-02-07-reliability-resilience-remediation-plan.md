# Reliability and Resilience Remediation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Eliminate critical security and tenant-isolation risks, harden error handling, reduce duplication, and restore clean typecheck status.

**Architecture:** Keep the current Elysia + Drizzle structure, but move trust boundaries to server-derived identity/session context, enforce tenant scoping at storage/query paths, and centralize duplicated route/key logic. Apply TDD-first changes for each risk area and preserve runtime behavior where not explicitly changed.

**Tech Stack:** TypeScript, Bun, Elysia, Drizzle ORM (D1), Cloudflare Workers (KV/R2/Queues), Vitest/Bun test.

### Task 1: Replace Header-Based RBAC With Session-Derived Authorization

**Files:**
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/auth/auth.middleware.ts`
- Modify: `apps/api/src/auth/rbac.ts`
- Test: `apps/api/src/auth/auth.middleware.test.ts`
- Test: `apps/api/src/main.test.ts`

**Step 1: Write failing tests for forged role headers**
- Add tests that send `x-edge-role: admin` without valid session and assert mutation routes remain forbidden/unauthorized.

**Step 2: Run targeted tests to verify failure**
- Run: `bun test apps/api/src/auth/auth.middleware.test.ts apps/api/src/main.test.ts`
- Expected: FAIL showing header-forgery path still grants access.

**Step 3: Implement minimal fix**
- Remove role/actor trust from request headers in pre-handler RBAC flow.
- Derive actor identity/role from authenticated session context only.

**Step 4: Re-run targeted tests**
- Run: `bun test apps/api/src/auth/auth.middleware.test.ts apps/api/src/main.test.ts`
- Expected: PASS.

**Step 5: Commit**
- `git add apps/api/src/app.ts apps/api/src/main.ts apps/api/src/auth/auth.middleware.ts apps/api/src/auth/rbac.ts apps/api/src/auth/auth.middleware.test.ts apps/api/src/main.test.ts`
- `git commit -m "fix(api): derive mutation authorization from authenticated session"`

### Task 2: Enforce Tenant Isolation for Sync and Change Log Reads

**Files:**
- Modify: `apps/api/src/database/schema/commands.schema.ts`
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/api/src/tenants/tenant-context.ts`
- Modify: `apps/api/drizzle/migrations/*` (new migration)
- Test: `apps/api/src/sync/sync.controller.test.ts`
- Test: `apps/api/src/tenants/tenant-integration.test.ts`

**Step 1: Write failing tenant-leak tests**
- Add tests proving tenant A cannot read tenant B change-log events from `/sync/pull` and stream.

**Step 2: Run targeted tests to verify failure**
- Run: `bun test apps/api/src/sync/sync.controller.test.ts apps/api/src/tenants/tenant-integration.test.ts`
- Expected: FAIL due to unscoped reads.

**Step 3: Implement minimal schema + query scoping**
- Add tenant scope field (or equivalent) to change-log/process metadata and write it during command execution.
- Filter pull/stream queries by tenant scope.
- Keep global compatibility for non-tenant routes.

**Step 4: Apply migration and re-run tests**
- Run: `bun run --filter edgecms-api db:generate`
- Run: `bun test apps/api/src/sync/sync.controller.test.ts apps/api/src/tenants/tenant-integration.test.ts`
- Expected: PASS.

**Step 5: Commit**
- `git add apps/api/src/database/schema/commands.schema.ts apps/api/src/commands/engine.ts apps/api/src/sync/sync.controller.ts apps/api/src/tenants/tenant-context.ts apps/api/drizzle/migrations`
- `git commit -m "fix(sync): enforce tenant-scoped change-log reads and writes"`

### Task 3: Implement Real CSRF Validation

**Files:**
- Modify: `apps/api/src/auth/csrf.middleware.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/main.ts`
- Test: `apps/api/src/auth/auth.middleware.test.ts`

**Step 1: Write failing CSRF authenticity tests**
- Add tests where non-empty invalid token is rejected and valid token/session combination passes.

**Step 2: Run targeted tests to verify failure**
- Run: `bun test apps/api/src/auth/auth.middleware.test.ts`
- Expected: FAIL because current logic only checks header presence.

**Step 3: Implement minimal secure validation**
- Add signed or session-bound token verification (double-submit or synchronizer pattern).
- Keep safe-method bypass.

**Step 4: Re-run targeted tests**
- Run: `bun test apps/api/src/auth/auth.middleware.test.ts`
- Expected: PASS.

**Step 5: Commit**
- `git add apps/api/src/auth/csrf.middleware.ts apps/api/src/app.ts apps/api/src/main.ts apps/api/src/auth/auth.middleware.test.ts`
- `git commit -m "fix(security): enforce authentic CSRF token validation"`

### Task 4: Harden Webhook Delivery Reliability

**Files:**
- Modify: `apps/api/src/webhooks/queue-consumer.ts`
- Modify: `apps/api/src/webhooks/queue-producer.ts`
- Modify: `apps/api/src/webhooks/webhooks.service.ts`
- Test: `apps/api/src/webhooks/queue-consumer.test.ts`
- Test: `apps/api/src/webhooks/queue-producer.test.ts`

**Step 1: Write failing tests for timer cleanup and stale subscription cache**
- Add test asserting timeout is always cleared in failure path.
- Add test asserting webhook enable/disable changes are reflected without worker restart.

**Step 2: Run targeted tests to verify failure**
- Run: `bun test apps/api/src/webhooks/queue-consumer.test.ts apps/api/src/webhooks/queue-producer.test.ts`
- Expected: FAIL.

**Step 3: Implement minimal fix**
- Move timeout cleanup into `finally` in consumer.
- Add TTL/event invalidation strategy for producer subscription cache.

**Step 4: Re-run targeted tests**
- Run: `bun test apps/api/src/webhooks/queue-consumer.test.ts apps/api/src/webhooks/queue-producer.test.ts`
- Expected: PASS.

**Step 5: Commit**
- `git add apps/api/src/webhooks/queue-consumer.ts apps/api/src/webhooks/queue-producer.ts apps/api/src/webhooks/webhooks.service.ts apps/api/src/webhooks/queue-consumer.test.ts apps/api/src/webhooks/queue-producer.test.ts`
- `git commit -m "fix(webhooks): improve delivery cleanup and subscription cache freshness"`

### Task 5: Remove Asset Key Duplication and Apply Tenant-Aware Keying

**Files:**
- Modify: `apps/api/src/assets/assets.service.ts`
- Modify: `apps/api/src/assets/assets.controller.ts`
- Modify: `apps/api/src/assets/r2-keys.ts`
- Modify: `apps/api/src/assets/image-pipeline.ts`
- Test: `apps/api/src/assets/assets.service.test.ts`
- Test: `apps/api/src/assets/assets.controller.test.ts`
- Test: `apps/api/src/assets/image-pipeline.test.ts`

**Step 1: Write failing tests for tenant-prefixed keys**
- Add tests that tenant routes store/read under `tenants/<slug>/...` and do not collide with global keys.

**Step 2: Run targeted tests to verify failure**
- Run: `bun test apps/api/src/assets/assets.service.test.ts apps/api/src/assets/assets.controller.test.ts apps/api/src/assets/image-pipeline.test.ts`
- Expected: FAIL.

**Step 3: Implement minimal fix**
- Route all key generation through `buildOriginalKey/buildVariantKey`.
- Thread tenant slug through upload/resolve/get public variant paths.

**Step 4: Re-run targeted tests**
- Run: `bun test apps/api/src/assets/assets.service.test.ts apps/api/src/assets/assets.controller.test.ts apps/api/src/assets/image-pipeline.test.ts`
- Expected: PASS.

**Step 5: Commit**
- `git add apps/api/src/assets/assets.service.ts apps/api/src/assets/assets.controller.ts apps/api/src/assets/r2-keys.ts apps/api/src/assets/image-pipeline.ts apps/api/src/assets/assets.service.test.ts apps/api/src/assets/assets.controller.test.ts apps/api/src/assets/image-pipeline.test.ts`
- `git commit -m "refactor(assets): centralize tenant-aware object key generation"`

### Task 6: Fix Typecheck Regressions in Test Mocks and Eden Contract Typing

**Files:**
- Modify: `apps/api/test-utils/typed-mock.ts`
- Modify: `apps/api/src/cache/invalidation.service.test.ts`
- Modify: `apps/api/src/cache/kv.service.test.ts`
- Modify: `apps/api/src/cache/snapshot.service.test.ts`
- Modify: `apps/api/src/entries/entries.service.test.ts`
- Modify: `apps/api/src/webhooks/queue-consumer.test.ts`
- Modify: `apps/admin/src/lib/eden-client.ts`

**Step 1: Write/adjust typing-focused tests where needed**
- Add assertions around typed mock helper contracts if needed to prevent future regression.

**Step 2: Run typecheck to verify current failure baseline**
- Run: `bun run typecheck`
- Expected: FAIL with current mock/Eden typing errors.

**Step 3: Implement minimal typing fix**
- Strengthen mock helper typing to preserve mocked method APIs (`mockResolvedValue`, etc.).
- Fix admin Eden generic usage so `treaty<App>` satisfies expected constraints.

**Step 4: Re-run typecheck and related tests**
- Run: `bun run typecheck`
- Run: `bun run test:api`
- Run: `bun run test:admin`
- Expected: all PASS.

**Step 5: Commit**
- `git add apps/api/test-utils/typed-mock.ts apps/api/src/cache/invalidation.service.test.ts apps/api/src/cache/kv.service.test.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/entries/entries.service.test.ts apps/api/src/webhooks/queue-consumer.test.ts apps/admin/src/lib/eden-client.ts`
- `git commit -m "fix(types): restore clean typecheck for test mocks and Eden client"`

### Task 7: Remove Route Duplication and Add Full Verification Gate

**Files:**
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `README.md` (or docs section if route registration behavior is documented)

**Step 1: Write a regression test for duplicate route registration**
- Add/extend route test to ensure one registration per endpoint and stable behavior.

**Step 2: Run targeted test to verify failure**
- Run: `bun test apps/api/src/main.test.ts`
- Expected: FAIL if duplicate registration is asserted.

**Step 3: Implement minimal cleanup**
- Remove duplicate `.use(assetsController)` and consolidate route wiring via shared app factory.

**Step 4: Run full verification**
- Run: `bun run lint`
- Run: `bun run typecheck`
- Run: `bun run test`
- Expected: all PASS.

**Step 5: Commit**
- `git add apps/api/src/app.ts apps/api/src/main.ts README.md`
- `git commit -m "chore(api): remove duplicate route wiring and finalize verification gate"`

## Final Validation Checklist
- No privilege decisions depend on user-supplied headers.
- Tenant-scoped sync cannot read/write cross-tenant records.
- CSRF validation checks authenticity, not just presence.
- Webhook processing cleans up resources and reflects webhook config updates.
- Asset object keys are tenant-aware and generated centrally.
- `bun run lint`, `bun run typecheck`, `bun run test` all pass.

## Rollout Notes
- Deploy DB migration before rolling out tenant-scoped sync reads/writes.
- Backfill tenant scope fields for existing rows if required by migration strategy.
- Enable production monitoring on auth failures, CSRF failures, sync conflict rates, and webhook retry rates.
