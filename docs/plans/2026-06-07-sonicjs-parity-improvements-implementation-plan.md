# SonicJS Parity Improvements Implementation Plan

## Source

- PRD: Current conversation request to improve EdgeCMS against SonicJS adoption and extension strengths.
- Comparison roadmap: `docs/comparisons/sonicjs-improvement-roadmap.md`
- Existing hypotheses: `docs/adversarial-hypotheses/sonicjs-improvement-2026-06-07.md`
- Context docs: `AGENTS.md`, `docs/public/README.md`, `docs/public/quickstart.md`, `docs/public/public-api.md`, `docs/public/frontend-integration.md`, `docs/public/plugin-sdk.md`, `docs/public/sample-plugins.md`, `templates/starter/README.md`
- ADRs: `docs/architecture-decisions.md`
- Missing context docs: `CONTEXT.md`, `CONTEXT-MAP.md`

## Goal

Make EdgeCMS easier to adopt, extend, and validate without changing its core stack. Preserve Elysia, Eden, React, Bun, Drizzle, and Cloudflare Workers. Copy SonicJS strengths around onboarding, package-shaped extension contracts, starter flow, example plugins, and proof-backed public delivery, while keeping EdgeCMS tenant isolation, trusted-plugin safety, and release gates intact.

## Non-Goals

- Do not migrate from Elysia to Hono or from React admin to HTMX.
- Do not build a full plugin marketplace.
- Do not support untrusted runtime plugin uploads.
- Do not publish npm packages until local contracts and examples pass acceptance checks.
- Do not add public plugin routes outside a reviewed safe namespace.
- Do not expand editor feature parity beyond the adoption/extension tranche unless tests prove it is required.

## Assumptions

- `@edgecms/plugin-sdk` can remain type-only for this tranche -> verify: SDK exports compile and examples import it without runtime coupling.
- Trusted catalog plugins are the first stable extension boundary -> verify: runtime loader, admin plugin panel, and docs use the same names and constraints.
- Starter template should be treated as an acceptance checklist, not a promised CLI -> verify: docs avoid `create-edgecms-app` install claims until CLI exists.
- Public docs can be made adoption-ready without moving internal release receipts -> verify: README and `docs/public/*` links resolve and reference real commands, env vars, files, and routes.
- Example plugins can prove extension seams without new route namespace support -> verify: examples avoid public routes except deferred preview-revalidation notes.

## Slices

### Slice 1: Public Adoption Docs Alignment

- Scope: Make README and public docs describe the exact local path from install to first published content and public read.
- Files likely touched: `README.md`, `docs/public/README.md`, `docs/public/quickstart.md`, `docs/public/public-api.md`, `docs/public/frontend-integration.md`
- Tests: link/path validation script or existing docs test if present.
- Verify: `bun run check:docs` if available, otherwise `bun scripts/validate-doc-links.ts` or a small one-off link/path check.
- Agent role: worker

### Slice 2: Plugin SDK Contract Hardening

- Scope: Align `@edgecms/plugin-sdk` exported types with trusted plugin runtime and admin API shapes.
- Files likely touched: `packages/plugin-sdk/src/index.ts`, `packages/plugin-sdk/package.json`, `apps/api/src/plugins/plugin-hooks.ts`, `apps/api/src/plugins/plugin-loader.ts`, `apps/api/src/plugins/trusted-plugin-catalog.ts`, `apps/admin/src/features/plugins/api.ts`, `docs/public/plugin-sdk.md`
- Tests: SDK import test, plugin loader tests, admin plugin API tests.
- Verify: `bun run --filter @edgecms/plugin-sdk typecheck` if script exists, `bun run --filter edgecms-api typecheck`, `bun run --filter edgecms-admin test src/features/plugins`
- Agent role: worker

### Slice 3: Example Plugins

- Scope: Add small trusted plugin examples that prove hooks, metadata, admin menu items, AI tools, fields, and safe health routes.
- Files likely touched: `examples/plugins/*`, `docs/public/sample-plugins.md`, `apps/api/src/plugins/trusted-plugin-catalog.ts`, plugin loader tests.
- Tests: one load test, one blocked/safety test, and one public behavior or health-route test per example.
- Verify: `bun run --filter edgecms-api test -- plugins`
- Agent role: worker

### Slice 4: Starter Template Acceptance

- Scope: Make `templates/starter` a concrete checklist for future `create-edgecms-app`, including env, migration, seed, dev, admin, and public read steps.
- Files likely touched: `templates/starter/README.md`, `templates/starter/.env.example`, `docs/public/quickstart.md`
- Tests: validate referenced commands and paths exist; no docs imply an installable CLI yet.
- Verify: path/link check plus manual doc review against H3 from adversarial hypotheses.
- Agent role: worker

### Slice 5: Public Delivery Proof

- Scope: Add or tighten smoke coverage that creates content, publishes it, and fetches it through public API with tenant, locale, preview/draft, cache, and error-shape assertions.
- Files likely touched: `apps/api/src/public*`, `apps/admin/e2e/*`, `scripts/smoke-e2e.ts`, `docs/public/public-api.md`
- Tests: public route tests and smoke script extension.
- Verify: `bun run test:api`, `bun run smoke:e2e:local`
- Agent role: main

### Slice 6: Positioning And Release Evidence

- Scope: Update positioning to explain why EdgeCMS differs from SonicJS and record proof commands/results for the completed tranche.
- Files likely touched: `README.md`, `docs/comparisons/sonicjs-improvement-roadmap.md`, `docs/goals/api-sub-ms-benchmarks/goal.md` or a new receipt under `docs/goals/*/notes`
- Tests: docs checks and release gate.
- Verify: `bun run check:all` or targeted fallback if unrelated repo dirt blocks full gate.
- Agent role: lead

## Adversarial Test Hypotheses

- File: `docs/testing/2026-06-07-sonicjs-parity-improvements-adversarial-hypotheses.md`
- Owner: Skeptic
- Prompt: "How might this code break in production while happy-path tests still pass?"
- Required fields: hypothesis, trigger, expected wrong behavior, invariant that must hold, test seam, priority, decision.
- TDD rule: execute one selected hypothesis per red-green cycle; defer low-value cases with a reason instead of bulk-writing speculative tests.
- Seed from existing file: `docs/adversarial-hypotheses/sonicjs-improvement-2026-06-07.md`

Initial hypotheses:

- SDK docs drift from runtime trusted plugin names.
- Workspace package changes break root scripts or Bun filters.
- Starter docs imply a CLI that does not exist.
- Example plugins encourage unsafe public routes or bypass tenant isolation.
- Public delivery smoke passes admin API but misses tenant/locale/cache behavior.

## Agent Team

- Lead: owns sequencing, integration, scope control, and final verification.
- Worker A: public docs and starter template. Write scope: `README.md`, `docs/public/*`, `templates/starter/*`.
- Worker B: plugin SDK and example plugins. Write scope: `packages/plugin-sdk/*`, `examples/plugins/*`, plugin docs, targeted plugin tests.
- Worker C: public delivery smoke and API assertions. Write scope: public route tests, smoke script, public API docs.
- Skeptic: writes hypotheses file, challenges SDK/runtime drift, tenant isolation, route namespace safety, docs overclaiming, and missing tests.

## Execution Order

1. Create `docs/testing/2026-06-07-sonicjs-parity-improvements-adversarial-hypotheses.md` from existing hypotheses -> verify: one P0/P1 hypothesis selected for first red-green cycle.
2. Align public docs and README positioning -> verify: docs link/path check and no `create-edgecms-app` overclaim.
3. Harden plugin SDK against runtime/admin shape -> verify: SDK import/typecheck plus plugin loader/admin plugin tests.
4. Add example trusted plugins -> verify: load, blocked/safety, and behavior tests.
5. Tighten starter checklist -> verify: referenced files, commands, and env vars exist.
6. Extend public delivery smoke -> verify: tenant, locale, preview/draft, cache, and error-shape assertions.
7. Run release gate -> verify: `bun run check:all` or document unrelated blockers with targeted green commands.
8. Record completion receipt -> verify: changed files, commands, results, manual checks, docs updated, risks, and follow-up tickets captured.

## Risks

- Tenant isolation regression -> mitigation: public delivery tests must assert cross-tenant misses and scoped cache keys.
- Plugin route escape -> mitigation: examples cannot register public routes until safe namespace tests exist.
- SDK/runtime drift -> mitigation: compile-time examples and tests import SDK types while runtime tests load trusted definitions.
- Docs overpromise -> mitigation: every public doc claim must map to existing command, file, route, or explicitly deferred item.
- Root gate blocked by unrelated dirty files -> mitigation: run targeted checks and record why full gate is not trusted.
- Cloudflare Worker hot-path cost/latency -> mitigation: use existing Worker optimization playbook before changing public route hot paths.

## Completion Criteria

- README and public docs explain EdgeCMS adoption path and SonicJS-relative positioning without stack churn.
- `@edgecms/plugin-sdk` remains coherent with trusted plugin runtime and admin plugin panel.
- At least two example plugins prove safe extension boundaries.
- Starter template has verified acceptance checklist and does not imply a shipped CLI.
- Public delivery proof covers published content read through public API with tenant and locale behavior.
- Adversarial hypotheses file exists and at least one high-value hypothesis is converted into a failing-then-passing test.
- Automated checks run and results are recorded, with any unrelated blocker clearly separated from tranche risk.
