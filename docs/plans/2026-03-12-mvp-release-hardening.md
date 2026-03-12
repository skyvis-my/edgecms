# MVP Release Hardening Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Restore a green baseline for EdgeCMS, close remaining MVP release blockers, and produce a verification-backed release readiness assessment.

**Architecture:** Execute in three workstreams. First recover the failing API baseline with regression tests and minimal fixes. Then audit and close remaining MVP-critical release gaps already described in the repository plan. Finish with full verification and a release readiness report that distinguishes repository-complete work from external operator actions.

**Tech Stack:** TypeScript, Bun, ElysiaJS, Drizzle ORM, Cloudflare Workers, React, Vite, GitHub Actions

---

### Task 1: Capture and Lock the Baseline Failures

**Files:**
- Modify: `none`
- Create: `docs/plans/2026-03-12-mvp-release-hardening-design.md`
- Create: `docs/plans/2026-03-12-mvp-release-hardening.md`

**Step 1: Confirm the failing release gates**

Run:
```bash
bun run check:all
```
Expected: FAIL in `apps/api` typecheck.

**Step 2: Confirm the failing build**

Run:
```bash
bun run build
```
Expected: FAIL in `apps/api` build.

**Step 3: Group failures by root-cause cluster**

Clusters:
- AI provider registry typing
- RBAC typing
- observability typing

**Step 4: Save design and plan docs**

Expected: both files exist under `docs/plans/`.

---

### Task 2: Fix AI Provider Registry Typing Regressions

**Files:**
- Modify: `apps/api/src/ai/providers/registry.ts`
- Test: `apps/api/src/tests/ai/providers/registry.test.ts`
- Test: `apps/api/src/tests/ai/provider-failover.test.ts`

**Step 1: Write or extend the failing tests**

Add tests that cover:
- selecting direct Qwen model
- selecting direct Gemini model
- selecting gateway-backed providers
- selecting both-provider failover path without violating `LanguageModel` typing assumptions

**Step 2: Run the AI provider tests to verify failure or reproduce the strict-type issue**

Run:
```bash
bun test apps/api/src/tests/ai/providers/registry.test.ts apps/api/src/tests/ai/provider-failover.test.ts
```
Expected: failing suite or compiler/type failure proving the regression.

**Step 3: Implement the minimal fix**

Adjust `registry.ts` so that:
- `LanguageModel` handling does not rely on invalid `Proxy` typing assumptions
- optional env values are narrowed before passing to provider constructors
- property access avoids symbol-index typing errors

**Step 4: Re-run the AI provider tests**

Run:
```bash
bun test apps/api/src/tests/ai/providers/registry.test.ts apps/api/src/tests/ai/provider-failover.test.ts
```
Expected: PASS.

**Step 5: Verify API typecheck for the touched area**

Run:
```bash
bun run --filter edgecms-api typecheck
```
Expected: AI provider errors removed.

---

### Task 3: Fix RBAC Typing Regressions

**Files:**
- Modify: `apps/api/src/auth/rbac.controller.ts`
- Modify: `apps/api/src/auth/rbac.repository.ts`
- Modify: `apps/api/src/auth/rbac.service.ts`
- Modify: `apps/api/src/tests/auth/authorization.test.ts`

**Step 1: Write or extend the failing tests**

Cover:
- tenant-scoped RBAC controller behavior with tenant context access
- custom role permission authorization using valid principal typing
- role creation path preserving required insert fields

**Step 2: Run the RBAC-focused tests to verify failure**

Run:
```bash
bun test apps/api/src/tests/auth/authorization.test.ts apps/api/src/tests/auth/rbac.service.test.ts apps/api/src/tests/auth/rbac.repository.test.ts
```
Expected: failure or compiler/type mismatch matching the baseline errors.

**Step 3: Implement the minimal fix**

Adjust RBAC code so that:
- tenant context access matches existing `hasTenantContext`/`TenantContext` patterns
- repository insert types match the Drizzle schema requirements
- service code supplies required fields consistently
- authorization tests use valid built-in tenant roles when the test is about principal typing, and custom permissions carry the behavioral variation

**Step 4: Re-run the RBAC-focused tests**

Run:
```bash
bun test apps/api/src/tests/auth/authorization.test.ts apps/api/src/tests/auth/rbac.service.test.ts apps/api/src/tests/auth/rbac.repository.test.ts
```
Expected: PASS.

**Step 5: Verify API typecheck for the touched area**

Run:
```bash
bun run --filter edgecms-api typecheck
```
Expected: RBAC errors removed.

---

### Task 4: Fix Observability Typing Regressions

**Files:**
- Modify: `apps/api/src/observability/metrics.ts`
- Modify: `apps/api/src/observability/tracing.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/tests/plugins/plugins.controller.test.ts`
- Test: `apps/api/src/tests/observability/metrics.test.ts`
- Test: `apps/api/src/tests/observability/tracing.test.ts`

**Step 1: Write or extend the failing tests**

Cover:
- request metrics flushing with typed sink callback parameters
- `traceparent` extraction and header creation behavior
- callback parameter typing in plugin tests

**Step 2: Run the observability-focused tests to verify failure**

Run:
```bash
bun test apps/api/src/tests/observability/metrics.test.ts apps/api/src/tests/observability/tracing.test.ts apps/api/src/tests/plugins/plugins.controller.test.ts
```
Expected: failure or compiler/type mismatch matching the baseline errors.

**Step 3: Implement the minimal fix**

Adjust code so that:
- split-derived metric names are safely narrowed to strings
- `traceparent` extraction never returns `undefined` where a string is required
- `app.ts` callback parameters are explicitly typed
- plugin test callbacks do not rely on implicit `any`

**Step 4: Re-run the observability-focused tests**

Run:
```bash
bun test apps/api/src/tests/observability/metrics.test.ts apps/api/src/tests/observability/tracing.test.ts apps/api/src/tests/plugins/plugins.controller.test.ts
```
Expected: PASS.

**Step 5: Verify API typecheck for the touched area**

Run:
```bash
bun run --filter edgecms-api typecheck
```
Expected: observability errors removed.

---

### Task 5: Re-Verify the Green Baseline

**Files:**
- Modify: `none`

**Step 1: Run full API verification**

Run:
```bash
bun run --filter edgecms-api typecheck
bun run --filter edgecms-api test
```
Expected: PASS.

**Step 2: Run repository-wide release gates**

Run:
```bash
bun run check:all
bun run build
```
Expected: PASS.

**Step 3: If failures remain, classify them**

Only proceed to MVP gap closure after the baseline is green.

---

### Task 6: Audit Existing MVP Release Plan Against Current Repo State

**Files:**
- Modify: `docs/plans/2026-02-27-mvp-production-release-plan.md` if status notes need correction
- Modify: `docs/deployment-runbook.md` if commands or prerequisites are inaccurate
- Modify: `README.md` if top-level release/deploy guidance is stale

**Step 1: Compare current repository state to planned MVP tasks**

Check:
- CI workflow presence
- env schema coverage
- deployment commands
- release/version metadata
- obviously unfinished MVP-critical UI/runtime behavior

**Step 2: Mark completed items vs outstanding items**

Expected: a short list of still-missing release-critical gaps.

**Step 3: Choose only the still-missing release-critical items**

Do not implement cosmetic or speculative tasks.

---

### Task 7: Implement Remaining Release-Critical Repo Gaps

**Files:**
- Modify: exact files discovered in Task 6
- Test: exact verification commands discovered in Task 6

**Step 1: Add a failing test or reproducible verification step for each gap**

Examples:
- missing workflow files
- stale env/runtime mismatch
- missing API version metadata
- inaccurate release docs

**Step 2: Implement the minimal fix for each selected gap**

Expected: repository now contains the minimum release scaffolding for MVP deployment.

**Step 3: Re-run targeted verification after each fix**

Run the smallest command that proves the gap is closed before moving on.

---

### Task 8: Final Release Verification and Readiness Report

**Files:**
- Modify: `none` unless final doc corrections are needed

**Step 1: Run the full release verification commands**

Run:
```bash
bun run check:all
bun run build
git status --short
git tag --sort=-version:refname -l 'v*' | head -5
```
Expected:
- checks pass
- build passes
- repo state is clearly understood
- release tag/changelog state is known

**Step 2: Summarize release readiness**

Produce:
- GO or NO-GO
- completed fixes
- remaining operator-side actions
- any residual risks

**Step 3: Commit if requested**

If the user wants a git commit:
```bash
git add -A
git commit -m "chore: harden MVP release readiness"
```
