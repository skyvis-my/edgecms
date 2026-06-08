# SonicJS Differentiator Tranche Implementation Plan

## Source

- PRD: Current conversation request to improve EdgeCMS against `SonicJs-Org/sonicjs`, then run `$to-implementation-plan` and `$execute-plan-using-agent-team`.
- Context docs: `AGENTS.md`, `docs/comparisons/sonicjs-improvement-roadmap.md`, `docs/plans/2026-06-07-sonicjs-followups-implementation-plan.md`, `docs/public/README.md`, `docs/public/quickstart.md`, `templates/starter/README.md`
- ADRs: none found in the repo root/docs scan.

## Goal

Ship the next safe EdgeCMS-vs-SonicJS improvement tranche: make the starter CLI/package proof harder to overclaim, and add a small admin collection config export capability so EdgeCMS can answer SonicJS's collection-code-export strength without changing the core stack or plugin trust model.

## Non-Goals

- Do not migrate from Elysia to Hono.
- Do not replace the React admin with HTMX.
- Do not publish packages to npm in this tranche.
- Do not add public plugin routes or untrusted runtime plugins.
- Do not build a plugin marketplace.

## Assumptions

- `packages/create-app` already contains the initial CLI implementation -> verify: package tests and filtered typecheck pass.
- Admin collection forms have a stable schema object that can be converted to TypeScript/JSON export text -> verify: unit test covers generated output from representative schema data.
- Collection export can start as copy/download text generation without changing API persistence -> verify: no API route or DB migration changes are required.
- Public plugin routes remain higher-risk than collection export -> verify: plan keeps them non-goal and hypothesis file records deferral.

## Slices

### Slice 1: Starter CLI Publish-Readiness Proof

- Scope: verify and tighten `create-edgecms-app` package shape, README claims, and fixture generation tests so adoption docs do not overclaim npm publication.
- Files likely touched: `packages/create-app/package.json`, `packages/create-app/src/index.ts`, `packages/create-app/src/index.test.ts`, `packages/create-app/README.md`, `docs/public/quickstart.md`
- Tests: `bun test packages/create-app`, `bun run --filter create-edgecms-app typecheck`
- Verify: generated temp fixture contains `.env.example`, package scripts, README, and valid JSON.
- Agent role: worker

### Slice 2: Admin Collection Config Export

- Scope: add deterministic collection schema export text generation and expose it in the admin collection editing flow.
- Files likely touched: `apps/admin/src/features/collections/**`, related tests under `apps/admin/src/features/collections/**` or `apps/admin/src/**/*.test.tsx`
- Tests: focused unit/component tests for export text generation and UI affordance.
- Verify: `bun run --filter edgecms-admin test -- <focused test>` and `bun run --filter edgecms-admin typecheck`
- Agent role: lead

### Slice 3: Public Docs Alignment

- Scope: document what is proven locally versus what still requires manual npm publish/deploy, and call out collection export as an EdgeCMS adoption helper.
- Files likely touched: `docs/public/quickstart.md`, `docs/public/README.md`, `docs/comparisons/sonicjs-improvement-roadmap.md`
- Tests: docs link/script reference checks if available; otherwise focused grep for stale overclaims.
- Verify: `bun run test:scripts` if docs scripts are touched; otherwise `git diff --check`.
- Agent role: worker

## Adversarial Test Hypotheses

- File: `docs/testing/2026-06-08-sonicjs-differentiator-tranche-adversarial-hypotheses.md`
- Owner: Skeptic
- Prompt: "How might this code break in production while happy-path tests still pass?"
- Required fields: hypothesis, trigger, expected wrong behavior, invariant that must hold, test seam, priority, decision.
- TDD rule: execute one selected hypothesis per red-green cycle; defer low-value cases with a reason instead of bulk-writing speculative tests.

## Agent Team

- Lead: owns sequencing, collection export integration, conflict resolution, and final verification.
- Worker A: owns `packages/create-app/**` and starter CLI verification.
- Worker B: owns public docs alignment only.
- Skeptic: writes adversarial break hypotheses, challenges adoption claims, generated-code correctness, tenant/public route deferrals, and missing tests.

## Execution Order

1. Check git status and preserve unrelated changes -> verify: dirty files listed before edits.
2. Write hypothesis file from skeptic track -> verify: file exists and selected hypotheses are marked.
3. Execute Slice 1 -> verify: `bun test packages/create-app` and filtered typecheck pass.
4. Execute Slice 2 -> verify: focused admin tests and typecheck pass.
5. Execute Slice 3 -> verify: docs avoid npm/deploy overclaim and comparison roadmap reflects current proof.
6. Run final checks -> verify: focused tests, feasible typechecks, and `git diff --check`.

## Risks

- Generated collection code can drift from runtime schema support -> mitigation: export from the same admin schema data shape and test representative fields.
- CLI/package docs can imply npm publication before release -> mitigation: explicitly mark local/private proof and manual publish step.
- Public plugin route work can weaken tenant isolation -> mitigation: keep route namespace work deferred from this tranche.
- Full repo checks can be expensive or affected by unrelated dirty files -> mitigation: run focused checks first and report any skipped broad checks.

## Completion Criteria

- Starter CLI proof remains green and docs distinguish local proof from npm publication.
- Admin can generate deterministic collection config export text for a representative collection.
- Adversarial hypotheses file exists with tested/deferred decisions.
- Focused tests/typechecks pass, or exact blockers are documented.
