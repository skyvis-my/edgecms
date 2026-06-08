# SonicJS Competitive Improvements Implementation Plan

## Source

- PRD: Current conversation scope: improve EdgeCMS versus `SonicJs-Org/sonicjs`.
- Comparison artifact: `docs/comparisons/sonicjs-improvement-roadmap.md`
- Public docs: `README.md`, `docs/public/README.md`, `docs/public/quickstart.md`, `docs/public/public-api.md`, `docs/public/frontend-integration.md`, `docs/public/plugin-sdk.md`, `docs/public/sample-plugins.md`
- Starter docs: `templates/starter/README.md`, `packages/create-app/README.md`
- Architecture docs: `docs/architecture-decisions.md`, `docs/architecture-review.md`
- ADRs: no dedicated ADR directory found; relevant decisions are in `docs/architecture-decisions.md`

## Goal

Make EdgeCMS more competitive against SonicJS without copying SonicJS framework choices. EdgeCMS should keep its Cloudflare Worker, Elysia, Eden, Drizzle, Bun, tenant-aware public delivery, AI command workflow, and release-check strengths, while closing adoption, extension, editorial polish, and performance-proof gaps that SonicJS currently communicates better.

## Non-Goals

- No migration from Elysia to Hono or React admin to HTMX.
- No marketplace UI in this tranche.
- No arbitrary third-party runtime plugin upload or untrusted plugin sandboxing.
- No anonymous public draft or preview route unless signed preview semantics are designed and tested first.
- No npm publication until package shape, generated project proof, and release approval are complete.
- No broad architecture refactor outside the touched vertical slices.

## Allowed Areas

- `packages/create-app`
- `templates/starter`
- `packages/plugin-sdk`
- `examples/plugins`
- `apps/api/src/plugins`
- `apps/admin/src/features/plugins`
- `apps/api/src/public`
- `apps/api/src/webhooks`
- `apps/api/src/entries`
- `apps/api/src/versioning`
- `apps/api/src/scheduling`
- `apps/admin/src/features/entries`
- `apps/admin/src/features/collections`
- `apps/admin/src/features/scheduling`
- `apps/admin/e2e`
- `scripts`
- `docs/public`
- `docs/comparisons`
- `docs/adversarial-hypotheses`

## Do Not Touch

- Auth/session model except where a slice explicitly needs signed preview authorization.
- Tenant isolation semantics except to add tests or harden existing public delivery paths.
- Cloudflare binding names or production deployment config unless a slice explicitly adds documented benchmark or smoke config.
- Existing unrelated dirty worktree changes unless execution confirms they are part of the active SonicJS tranche.

## Assumptions

- `packages/create-app` is private but already has a real local CLI shape -> verify with package tests, generated fixture validation, and docs claim scan.
- Trusted catalog plugins are the correct near-term extension boundary -> verify with loader/controller/admin tests and route-prefix tests.
- Public delivery is a durable differentiator over SonicJS -> verify with tenant, locale, published-only, cache, and webhook revalidation tests.
- Editorial parity gaps can be closed incrementally without changing core content storage -> verify with focused entry form, command, versioning, and scheduling tests before any schema change.
- Current worktree already contains many unstaged SonicJS-related files -> execution must inspect diffs before editing and preserve user changes.

## Slices

### Slice 1: Starter CLI Hardening

- Scope: make local `create-edgecms-app` proof strong enough to become publishable later, without claiming npm availability yet.
- Files likely touched: `packages/create-app`, `templates/starter`, `docs/public/quickstart.md`, `templates/starter/README.md`, `README.md`
- Behavior:
  - Generated starter includes minimal admin/API workspace shape.
  - Generated starter includes copy-safe `.env.example` values.
  - Generated starter includes `bun run validate`.
  - Generated starter can seed one tenant, collection, entry, media fixture, and trusted plugin status fixture.
  - Docs continue to say package is private until publish approval.
- Tests:
  - `bun test packages/create-app/src/index.test.ts`
  - `bun --filter create-edgecms-app typecheck`
  - Generate into a temporary directory and run `bun install` plus `bun run validate` if package deps allow it locally.
- Verify:
  - Claim scan finds no public `bunx create-edgecms-app`/npm install promise outside explicit private-status wording.
- Agent role: Worker A

### Slice 2: Trusted Plugin Contract Proof

- Scope: prove the safe plugin boundary with small sample plugins and tests.
- Files likely touched: `packages/plugin-sdk`, `examples/plugins`, `apps/api/src/plugins`, `apps/api/src/tests/plugins`, `apps/admin/src/features/plugins`, `docs/public/plugin-sdk.md`, `docs/public/sample-plugins.md`
- Behavior:
  - Audit Trace proves command lifecycle hooks and plugin health route.
  - SEO Metadata proves custom field descriptor, AI tool command generation, admin menu metadata, and health route.
  - Preview Revalidation proves signed outbound revalidation through existing webhook/event seams.
  - Form Capture remains deferred until public plugin namespace has tenant/auth/cache tests.
  - Plugin routes stay under `/api/admin/plugins/:pluginName/*`.
- Tests:
  - Plugin SDK package check/build.
  - Loader tests for loaded, disabled, blocked, duplicate, and timeout states.
  - Controller tests for route namespace rejection.
  - Admin plugin panel/API tests for loaded, disabled, and blocked states.
  - Example plugin typecheck.
- Verify:
  - `bun --filter @edgecms/plugin-sdk check`
  - `bun test apps/api/src/tests/plugins`
  - `bun test apps/admin/src/features/plugins`
- Agent role: Worker B

### Slice 3: Public Delivery And Revalidation DX

- Scope: make frontend integrators productive without learning admin internals.
- Files likely touched: `apps/api/src/public`, `apps/api/src/tests/public`, `apps/api/src/webhooks`, `apps/api/src/tests/webhooks`, `docs/public/public-api.md`, `docs/public/frontend-integration.md`, `docs/public/quickstart.md`
- Behavior:
  - Public reads remain tenant-scoped, locale-deterministic, and published-only.
  - Cache headers and invalidation semantics are visible in docs and tests.
  - Webhook-driven revalidation examples cover Next.js, Astro, and plain fetch.
  - Preview docs keep secrets server-side and do not imply anonymous public draft reads.
  - Typed public client remains deferred until route contract is stable.
- Tests:
  - Public controller/service tests for tenant isolation, locale, status filtering, cache headers, and error shape.
  - Webhook tests for signed revalidation, destination policy, retries, and dry-run behavior.
- Verify:
  - `bun test apps/api/src/tests/public`
  - `bun test apps/api/src/tests/webhooks`
  - `bun run smoke:e2e:local`
- Agent role: Worker C

### Slice 4: Editorial Parity Gap Closure

- Scope: close the SonicJS-visible editorial gaps with narrow vertical behavior, not broad editor platform work.
- Files likely touched: `apps/admin/src/features/entries`, `apps/admin/src/features/collections`, `apps/admin/src/features/scheduling`, `apps/api/src/entries`, `apps/api/src/commands`, `apps/api/src/versioning`, `apps/api/src/scheduling`, `packages/schemas`
- Behavior:
  - Richtext field type has clear admin input, validation, and persisted value semantics.
  - Entry form supports draft recovery or autosave only where conflict behavior is explicit.
  - Entry duplication creates a draft copy without copying publish state or schedule.
  - Signed preview flow is designed around server-only token handling and tenant scope.
  - Existing versioning and scheduling UI get parity-level happy-path and failure tests.
- Tests:
  - Entry form layout and behavior tests.
  - Collection field editor tests for richtext options.
  - Command handler tests for duplicate, publish, unpublish, schedule, cancel schedule.
  - Versioning tests for restore/preview semantics if preview is implemented.
  - E2E smoke for publish/read/schedule stays passing.
- Verify:
  - `bun test apps/admin/src/features/entries`
  - `bun test apps/admin/src/features/collections`
  - `bun test apps/admin/src/features/scheduling`
  - `bun test apps/api/src/tests/commands`
  - `bun test apps/api/src/tests/commands/handlers`
  - `bun run test:prd-smoke`
- Agent role: Worker D

### Slice 5: Performance Proof And Release Gate

- Scope: give EdgeCMS measurable edge-performance proof instead of unverifiable marketing claims.
- Files likely touched: `scripts`, `apps/api/src/observability/performance-goals.ts`, `package.json`, `docs/public/quickstart.md`, `docs/comparisons/sonicjs-improvement-roadmap.md`
- Behavior:
  - Add a benchmark or smoke timing script for public read p50/p95 against local Worker and optional deployed URL.
  - Keep local proof and deployed proof separate.
  - Wire local perf proof into release checks only if it is deterministic enough for CI.
  - Document how to run deployed perf proof manually when remote credentials are present.
- Tests:
  - Script tests for timing aggregation and threshold reporting.
  - Release check verifies command wiring without requiring deployed credentials.
- Verify:
  - `bun test scripts`
  - `bun run check:release`
  - Optional: `EDGE_CMS_URL=<url> bun run smoke:e2e:remote`
- Agent role: Worker E

### Slice 6: Public Comparison And Claim Hygiene

- Scope: update public-facing comparison and README only after behavior is proven.
- Files likely touched: `README.md`, `docs/public/README.md`, `docs/comparisons/sonicjs-improvement-roadmap.md`, `docs/public/quickstart.md`, `docs/public/plugin-sdk.md`, `docs/public/sample-plugins.md`
- Behavior:
  - Comparison explains where EdgeCMS is stronger: tenant-aware public delivery, AI command execution, Cloudflare Worker ops, release checks, local smoke proof.
  - Comparison honestly states remaining gaps: npm publication, marketplace, untrusted plugin upload, public plugin routes.
  - Docs link to exact proof commands.
  - Docs avoid external-install, deployed-proof, marketplace, and sandboxing overclaims.
- Tests:
  - Docs link scan if available.
  - Claim scan for forbidden phrases and stale claims.
- Verify:
  - `bun run check:merge-markers`
  - `bun run check:all`
- Agent role: Lead

## Adversarial Test Hypotheses

- File: `docs/adversarial-hypotheses/sonicjs-competitive-improvements-2026-06-08.md`
- Owner: Skeptic
- Prompt: "How might this code break in production while happy-path tests still pass?"
- Required fields: hypothesis, trigger, expected wrong behavior, invariant that must hold, test seam, priority, decision.
- TDD rule: execute one selected hypothesis per red-green cycle; defer low-value cases with a reason instead of bulk-writing speculative tests.
- Initial hypothesis categories:
  - Starter generation works in-repo but fails in a clean external directory.
  - Plugin SDK types compile while runtime trusted catalog rejects equivalent definitions.
  - Plugin route registration bypasses tenant/auth/public route boundaries.
  - Public delivery leaks draft, preview, archived, or cross-tenant content.
  - Revalidation webhook sends secrets to untrusted destinations.
  - Autosave overwrites newer entry changes or creates broken versions.
  - Duplicate entry copies published state, schedule, or slug incorrectly.
  - Perf proof measures Vite/admin or cached local responses instead of public delivery.
  - Docs claim npm/deployed/marketplace support before release evidence exists.

## Agent Team

- Lead: owns sequencing, dirty-worktree safety, integration, docs claim hygiene, and final verification.
- Worker A: starter CLI and generated template.
- Worker B: plugin SDK, trusted catalog, example plugins, and plugin tests.
- Worker C: public delivery, cache behavior, and webhook revalidation.
- Worker D: editorial parity slice across entry form, field editor, commands, scheduling, and versioning.
- Worker E: performance proof and release-gate script wiring.
- Skeptic: writes adversarial hypotheses, challenges adoption claims, tenant isolation, auth/security, route safety, data loss, rollback, performance measurement validity, and missing tests.

## Execution Order

1. Inspect dirty worktree and map existing SonicJS changes -> verify: `git status --short --branch` plus focused diffs for touched files.
2. Create adversarial hypothesis file -> verify: one P1/P2 hypothesis selected for first red-green cycle.
3. Complete Starter CLI Hardening -> verify: package tests, generated fixture validation, docs claim scan.
4. Complete Trusted Plugin Contract Proof -> verify: plugin SDK check, API plugin tests, admin plugin tests, route namespace tests.
5. Complete Public Delivery And Revalidation DX -> verify: public route tests, webhook tests, local smoke.
6. Complete Editorial Parity Gap Closure -> verify: admin feature tests, command handler tests, PRD smoke.
7. Complete Performance Proof And Release Gate -> verify: script tests and `check:release`.
8. Update public comparison/docs -> verify: claim scan, `check:merge-markers`, `check:all`.

## Risks

- Dirty worktree overlap -> mitigation: preserve existing edits, inspect focused diffs before modifying touched files.
- Tenant isolation regression -> mitigation: public route tests must cover tenant slug, locale, status, cache key, and route prefix behavior.
- Plugin extensibility overreach -> mitigation: keep trusted catalog boundary; keep public plugin routes and untrusted uploads deferred.
- Starter overclaims -> mitigation: docs claim scan blocks npm/public install wording until release approval.
- Autosave data loss -> mitigation: start with explicit draft recovery or conflict-aware autosave only; do not silently overwrite newer server versions.
- Preview secret leakage -> mitigation: signed tokens stay server-side; browser examples never expose admin credentials or preview secrets.
- Performance test flakiness -> mitigation: local CI script should check aggregation and route targeting; deployed thresholds stay manual until stable.
- Release scope creep -> mitigation: no marketplace, sandboxing, or broad editor framework work in this plan.

## Completion Criteria

- A clean checkout can generate a local starter, install it, and run validation without Cloudflare production credentials.
- Trusted sample plugins prove hooks, admin route descriptors, AI tool generation, admin menu metadata, health/status, and blocked-state handling.
- Public delivery docs and tests prove tenant isolation, locale behavior, published-only reads, cache semantics, and webhook revalidation.
- Editorial workflow has tested improvements for richtext, duplicate draft, preview/signing or explicit preview deferral, scheduling, and versioning.
- Performance proof reports public-read timing without confusing local proof with deployed proof.
- Public docs and comparison state only shipped or locally proven behavior.
- `bun run check:all` passes, or any failure is documented with exact owner and blocker.
