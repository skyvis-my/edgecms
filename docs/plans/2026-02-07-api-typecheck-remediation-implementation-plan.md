# API Typecheck Remediation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Eliminate all `edgecms-api` TypeScript typecheck errors while preserving current runtime behavior and existing passing test outcomes.

**Architecture:** Fix the type failures in dependency order: first establish reusable test typing helpers for mocked repositories/services, then migrate failing test suites by domain (cache/entries/commands/webhooks), then resolve remaining production-source type errors (`Env` shape, `unknown` response parsing). Keep changes mechanical, low-risk, and focused on typing correctness only. Validate continuously with targeted `tsc --noEmit` runs and full test/typecheck gates at the end.

**Tech Stack:** TypeScript 5.9, Bun test runner, ElysiaJS, Drizzle ORM, Cloudflare Workers types.

---

### Task 0: Baseline Error Snapshot and Scope Lock

**Files:**
- Modify: `none`
- Create: `docs/plans/2026-02-07-api-typecheck-error-inventory.md`

**Step 1: Capture baseline compiler output**

Run:
```bash
bun run typecheck > /tmp/edgecms-typecheck-before.out 2>&1 || true
```
Expected: root typecheck fails with `edgecms-api` errors.

**Step 2: Generate grouped error inventory**

Run:
```bash
rg "edgecms-api typecheck:" /tmp/edgecms-typecheck-before.out > /tmp/edgecms-api-errors.txt
```
Then summarize by file into `docs/plans/2026-02-07-api-typecheck-error-inventory.md`.

**Step 3: Commit**

No commit for baseline task.

---

### Task 1: Introduce Typed Mock Helper Utilities (Foundation)

**Files:**
- Create: `apps/api/test-utils/typed-mock.ts`
- Modify: `apps/api/test-utils/mock-env.ts`
- Test: `apps/api/test-utils/typed-mock.test.ts`

**Step 1: Write failing helper tests**

Add tests that verify helpers provide typed `vi.mocked(...)` wrappers for:
- repository object methods,
- function mocks (`fetch`, `KV.get`),
- partial `Env` with safe cast helper.

**Step 2: Run helper tests to confirm failure**

Run:
```bash
bun test apps/api/test-utils/typed-mock.test.ts
```
Expected: failure until helpers are implemented.

**Step 3: Implement helper module**

Implement generic helpers:
- `asMockedFn<T extends (...args: any[]) => any>(fn: T)`
- `asMockedObj<T extends object>(obj: T)`
- `asCommandEnv(value: Partial<Env>)` returning safe `CommandContext['env']`

**Step 4: Re-run helper tests**

Run:
```bash
bun test apps/api/test-utils/typed-mock.test.ts
```
Expected: pass.

**Step 5: Commit**

```bash
git add apps/api/test-utils/typed-mock.ts apps/api/test-utils/mock-env.ts apps/api/test-utils/typed-mock.test.ts
git commit -m "test(types): add typed mock helpers for api test suites"
```

---

### Task 2: Cache + Entries Test Typing Migration

**Files:**
- Modify: `apps/api/src/cache/invalidation.service.test.ts`
- Modify: `apps/api/src/cache/kv.service.test.ts`
- Modify: `apps/api/src/cache/snapshot.service.test.ts`
- Modify: `apps/api/src/entries/entries.service.test.ts`
- Modify: `apps/api/src/entries/entries.controller.test.ts`

**Step 1: Migrate mocks to typed helpers**

Replace untyped direct property access (`.mockResolvedValue`, `.mockImplementation`) on imported functions with `asMockedFn(...)` / `vi.mocked(...)` wrappers.

**Step 2: Resolve `unknown` JSON body assertions**

For controller tests, cast parsed responses to explicit interfaces before field access.

**Step 3: Resolve implicit `any` callback params**

Add explicit annotations where compiler flags `TS7006`.

**Step 4: Verify task scope**

Run:
```bash
bun run --cwd apps/api typecheck --pretty false
```
Expected: cache/entries-related errors removed.

**Step 5: Commit**

```bash
git add apps/api/src/cache/invalidation.service.test.ts apps/api/src/cache/kv.service.test.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/entries/entries.service.test.ts apps/api/src/entries/entries.controller.test.ts
git commit -m "test(types): fix cache and entries suite typing"
```

---

### Task 3: Commands + Handlers Typing Migration

**Files:**
- Modify: `apps/api/src/commands/commands.controller.ts`
- Modify: `apps/api/src/commands/commands.controller.test.ts`
- Modify: `apps/api/src/commands/diff.service.test.ts`
- Modify: `apps/api/src/commands/handlers/entry-handlers.test.ts`
- Modify: `apps/api/src/commands/handlers/publishing-handlers.test.ts`
- Modify: `apps/api/src/commands/handlers/scheduling-handlers.test.ts`

**Step 1: Fix production type in controller context env**

Update `CommandContext['env']` assignment to use a compatible typed shape (or extend expected type with index signature-safe interface).

**Step 2: Refactor handler tests to typed module mocks**

Use `vi.mocked(...)` and helper casts for mocked service/repository modules rather than casting entire modules to `Mock` objects.

**Step 3: Fix iterable/tuple and optional access typing errors**

Address `TS2488`, `TS2554`, and similar strictness errors in command tests.

**Step 4: Verify task scope**

Run:
```bash
bun run --cwd apps/api typecheck --pretty false
```
Expected: command/handler-related errors removed.

**Step 5: Commit**

```bash
git add apps/api/src/commands/commands.controller.ts apps/api/src/commands/commands.controller.test.ts apps/api/src/commands/diff.service.test.ts apps/api/src/commands/handlers/entry-handlers.test.ts apps/api/src/commands/handlers/publishing-handlers.test.ts apps/api/src/commands/handlers/scheduling-handlers.test.ts
git commit -m "test(types): fix command engine and handler typing"
```

---

### Task 4: Webhooks + Queue Typing Migration

**Files:**
- Modify: `apps/api/src/webhooks/queue-consumer.test.ts`
- Modify: `apps/api/src/webhooks/queue-producer.test.ts`
- Modify: `apps/api/src/webhooks/webhooks.service.test.ts`

**Step 1: Fix `MessageBatch` compatibility in queue tests**

Create typed test batch builders with required `ackAll`/`retryAll` members and safe casts.

**Step 2: Fix fetch mocking types**

Use a typed wrapper around `globalThis.fetch` mock to remove `mockResolvedValue` typing errors.

**Step 3: Fix private property access in producer tests**

Replace direct `.listeners` access with behavior/assertion via public API/events.

**Step 4: Fix optional call-site strictness**

Resolve `possibly undefined` (`TS18048`) on captured call variables via guards/assertions.

**Step 5: Verify task scope**

Run:
```bash
bun run --cwd apps/api typecheck --pretty false
```
Expected: webhooks-related errors removed.

**Step 6: Commit**

```bash
git add apps/api/src/webhooks/queue-consumer.test.ts apps/api/src/webhooks/queue-producer.test.ts apps/api/src/webhooks/webhooks.service.test.ts
git commit -m "test(types): fix queue and webhooks typing errors"
```

---

### Task 5: Final Residual Error Cleanup

**Files:**
- Modify: any remaining files reported by `bun run --cwd apps/api typecheck --pretty false`

**Step 1: Resolve remaining low-count errors**

Common expected residuals:
- `TS18046` unknown JSON body reads,
- `TS2578` stale `@ts-expect-error`,
- isolated `TS2322` assignment narrowing.

**Step 2: Verify clean API typecheck**

Run:
```bash
bun run --cwd apps/api typecheck --pretty false
```
Expected: zero errors.

**Step 3: Commit**

```bash
git add -A
git commit -m "chore(types): clear remaining edgecms-api typecheck errors"
```

---

## Final Verification

Run:
```bash
bun run typecheck
bun run test:api
bun run test:admin
```

Expected:
- root typecheck succeeds for all workspaces,
- API tests stay green,
- Admin tests stay green.

## Rollback Safety

If a typing change risks runtime behavior, prefer:
1. adding explicit local type guards,
2. narrowing in test-only code,
3. avoiding production logic changes unless compiler error is in production source.

## Open Decisions

1. Whether to standardize on `vi.mocked(...)` across all API tests now or only in failing files.
2. Whether to add shared typed fixtures for Cloudflare queue/message objects to reduce repeated casts.
3. Whether to enforce `no-explicit-any` in API tests after remediation (follow-up hardening).
