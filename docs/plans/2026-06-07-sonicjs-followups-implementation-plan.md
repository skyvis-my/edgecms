# SonicJS Follow-ups Implementation Plan

## Source

- Request: plan remaining follow-ups from the SonicJS comparison tranche.
- Comparison roadmap: `docs/comparisons/sonicjs-improvement-roadmap.md`
- Public docs: `docs/public/README.md`, `docs/public/plugin-sdk.md`, `docs/public/sample-plugins.md`, `docs/public/public-api.md`, `docs/public/frontend-integration.md`
- Starter checklist: `templates/starter/README.md`
- Current plugin runtime seams: `apps/api/src/plugins/plugin-loader.ts`, `apps/api/src/plugins/trusted-plugin-catalog.ts`, `apps/api/src/plugins/plugins.controller.ts`
- Current public API seam: `apps/api/src/public/public.controller.ts`
- Current SDK package: `packages/plugin-sdk/package.json`, `packages/plugin-sdk/src/index.ts`
- ADRs: none directly found for these three follow-ups.

## Goal

Close the remaining SonicJS parity gaps by shipping a real `create-edgecms-app` CLI, a safe public plugin route namespace that can support Form Capture, and a publishable `@edgecms/plugin-sdk` package. Each slice must produce a verifiable capability without weakening Cloudflare Worker runtime safety, tenant isolation, plugin sandboxing, or existing admin/public API contracts.

## Non-Goals

- No plugin marketplace UI.
- No arbitrary uploaded plugin code execution.
- No public Form Capture plugin implementation before public plugin routing exists.
- No framework migration away from Elysia, Bun workspaces, Drizzle, Eden, or Cloudflare Workers.
- No broad rewrite of public content route response envelopes.
- No npm publish/deploy from local machine unless explicitly requested after package checks pass.

## Assumptions

- `templates/starter` is the source for the future CLI template -> verify by generating a fixture app from it and running its documented checks.
- Public plugin routes should be explicitly namespaced, not mixed with normal public content routes -> verify route sandbox tests reject non-namespaced plugin routes.
- `@edgecms/plugin-sdk` can remain type/helper-only and should not import API runtime modules -> verify package build/import checks without Cloudflare bindings.
- Existing root `workspaces: ["apps/*", "packages/*"]` can include `packages/create-app` and `packages/plugin-sdk` without breaking root checks -> verify filtered package scripts and root type/build gates.
- Current `packages/plugin-sdk` source export is acceptable only inside repo; publishable packaging needs `dist` output -> verify packed artifact contents before calling the package publish-ready.

## Slices

### Slice 1: Publishable Plugin SDK Package

- Scope: turn `packages/plugin-sdk` from private TS-source workspace package into a publishable package artifact.
- Files likely touched:
  - `packages/plugin-sdk/package.json`
  - `packages/plugin-sdk/src/index.ts`
  - packages/plugin-sdk/tsconfig.json (new)
  - packages/plugin-sdk/README.md (new)
  - root/package workspace scripts only if needed
  - `docs/public/plugin-sdk.md`
- Implementation notes:
  - Add `dist` build output with `.js` and `.d.ts`.
  - Keep package dependency-free unless a helper truly needs one.
  - Keep `private: true` until final publish approval, but make package shape publish-ready.
  - Add `files`, `exports`, `types`, `sideEffects`, and package scripts.
  - Prefer `tsc` declaration/build path over bundler complexity unless tests prove it is insufficient.
  - Do not import from `apps/api`.
- Tests:
  - package build
  - package import from source and dist
  - `npm pack --dry-run` or Bun equivalent artifact inspection
  - API typecheck to confirm no regressions
- Verify:
  - `/Users/nanfengcheong/.bun/bin/bun run --filter @edgecms/plugin-sdk build`
  - `/Users/nanfengcheong/.bun/bin/bun -e "await import('./packages/plugin-sdk/dist/index.js')"`
  - `/Users/nanfengcheong/.bun/bin/bun run --filter edgecms-api typecheck`
- Agent role: Worker A

### Slice 2: Public Plugin Route Namespace

- Scope: add a safe route namespace for trusted public plugin routes without enabling arbitrary public routing.
- Files likely touched:
  - `apps/api/src/plugins/plugin-loader.ts`
  - `apps/api/src/plugins/trusted-plugin-catalog.ts`
  - `apps/api/src/plugins/plugins.controller.ts` if status metadata needs to split admin/public routes
  - `apps/api/src/app.ts`
  - `apps/api/src/tests/plugins/plugin-loader.test.ts`
  - `apps/api/src/tests/plugins/plugins.controller.test.ts`
  - `docs/public/plugin-sdk.md`
  - `docs/public/sample-plugins.md`
- Implementation notes:
  - Keep existing admin route allowance: `/api/admin/plugins/:pluginName/*`.
  - Add an explicit public namespace, recommended: `/api/public/plugins/:pluginName/*`.
  - In tenant-scoped mode, route should mount under existing tenant group as `/api/tenants/:tenantSlug/api/public/plugins/:pluginName/*`.
  - Route safety must inspect every route path from the plugin route factory.
  - A plugin route factory throw must block that route and not abort plugin load.
  - Separate loaded route metadata by type if needed: admin routes vs public routes.
  - Public routes must not bypass tenant resolution; use existing tenant middleware mounting when under tenant group.
- Tests:
  - trusted plugin public route loads only under allowed namespace
  - public route outside namespace is blocked
  - admin route rules still pass
  - route factory throw still isolated
  - tenant-scoped public plugin route receives tenant context or at least cannot read cross-tenant state
- Verify:
  - `/Users/nanfengcheong/.bun/bin/bun test apps/api/src/tests/plugins/plugin-loader.test.ts apps/api/src/tests/plugins/plugins.controller.test.ts`
  - `/Users/nanfengcheong/.bun/bin/bun run --filter edgecms-api typecheck`
- Agent role: Worker B

### Slice 3: Form Capture Plugin Readiness

- Scope: update sample plugin docs and add a minimal trusted catalog fixture only after Slice 2 route namespace exists.
- Files likely touched:
  - `apps/api/src/plugins/trusted-plugin-catalog.ts`
  - `apps/api/src/tests/plugins/plugin-loader.test.ts`
  - apps/api/src/tests/plugins/form-capture-plugin.test.ts (optional new)
  - `docs/public/sample-plugins.md`
- Implementation notes:
  - Start with route and validation fixture, not full product UI.
  - Public POST path should be namespaced: `/api/public/plugins/form-capture/submit`.
  - If persistence is needed, use an existing entry/collection path only after tenant invariant is clear; otherwise keep first fixture as validation-only route.
  - No Turnstile implementation in this slice unless existing middleware makes it trivial.
- Tests:
  - invalid payload rejected
  - route available only in public plugin namespace
  - tenant scoped route cannot run without tenant context where required
- Verify:
  - plugin route tests from Slice 2 plus Form Capture fixture test
  - API typecheck
- Agent role: Worker B or follow-up Worker C after Slice 2 lands

### Slice 4: Real `create-edgecms-app` CLI Package

- Scope: add a workspace CLI package that can generate a starter app from `templates/starter`.
- Files likely touched:
  - `packages/create-app/package.json`
  - `packages/create-app/src/index.ts`
  - `packages/create-app/templates/starter/**` or `templates/starter/**`
  - `packages/create-app/README.md`
  - `templates/starter/README.md`
  - `docs/public/quickstart.md`
  - root `package.json` only if needed for scripts
- Implementation notes:
  - CLI name: `create-edgecms-app`.
  - Start with one template: `starter`.
  - CLI should fail if target dir exists and is non-empty unless `--force` is passed.
  - Generate `.env.example`, package scripts, README, and minimal workspace layout.
  - Do not copy full internal app code unless starter acceptance says it is stable.
  - Prefer a fixture generator test over snapshot-heavy tests.
- Tests:
  - CLI help output
  - generate into temp dir
  - refuses non-empty dir
  - generated files parse as JSON/TS where applicable
  - generated README commands match available scripts
- Verify:
  - `/Users/nanfengcheong/.bun/bin/bun test packages/create-app`
  - generated fixture inspection script
  - `/Users/nanfengcheong/.bun/bin/bun run --filter create-edgecms-app typecheck`
- Agent role: Worker C

### Slice 5: End-to-End Adoption Proof

- Scope: prove the three packages/features work together from a clean generated fixture.
- Files likely touched:
  - `scripts/` only if adding a reusable local verification script is needed
  - `docs/public/quickstart.md`
  - `templates/starter/README.md`
- Implementation notes:
  - Generate starter into a temp dir.
  - Install or link local packages as workspace/file deps.
  - Run the minimum non-network verification.
  - Do not require Cloudflare credentials.
- Tests:
  - generated project installs or validates package metadata
  - generated project imports `@edgecms/plugin-sdk`
  - starter docs point to real commands
- Verify:
  - local temp fixture script
  - docs refs check
  - `git diff --check`
- Agent role: Lead

## Adversarial Test Hypotheses

- File: `docs/adversarial-hypotheses/sonicjs-followups-2026-06-07.md`
- Owner: Skeptic
- Prompt: "How might the CLI, public plugin route namespace, or publishable SDK break in production while happy-path tests still pass?"
- Required fields: hypothesis, trigger, expected wrong behavior, invariant that must hold, test seam, priority, decision.
- TDD rule: execute one selected high-priority hypothesis per red-green cycle; defer lower-value cases with reason.

Seed hypotheses:

- SDK package builds locally but packed artifact omits `.d.ts` or points exports at missing files.
- SDK accidentally imports `apps/api` runtime modules, making external installation require Cloudflare Worker bindings.
- Public plugin route allows `/api/public/plugins/other-plugin/*` or normal `/api/public/:collectionSlug` collision.
- Tenant-scoped public plugin route bypasses tenant middleware and reads global state.
- CLI overwrites non-empty target dir.
- CLI generated `package.json` scripts drift from docs.
- Generated starter requires secrets or Cloudflare credentials for basic validation.

## Agent Team

- Lead: sequencing, integration, conflict resolution, final verification, and docs consistency.
- Worker A: publishable SDK package. Write scope: `packages/plugin-sdk/**`, SDK docs.
- Worker B: public plugin route namespace and Form Capture readiness. Write scope: `apps/api/src/plugins/**`, `apps/api/src/tests/plugins/**`, relevant docs.
- Worker C: `create-edgecms-app` CLI and starter template. Write scope: `packages/create-app/**`, `templates/starter/**`, quickstart docs.
- Skeptic: read-only unless explicitly assigned a fix. Owns adversarial hypotheses, route collision risks, package-publishing risks, tenant isolation, and generated app safety.

## Execution Order

1. Create adversarial hypotheses file -> verify: file exists and contains route, SDK packaging, and CLI overwrite hypotheses.
2. Package `@edgecms/plugin-sdk` for publish-ready local artifact -> verify: SDK build/import/pack checks pass.
3. Add public plugin route namespace -> verify: route safety and API typecheck pass.
4. Update Form Capture from deferred spec to namespace-backed fixture -> verify: invalid payload and namespace tests pass.
5. Add `create-edgecms-app` CLI package -> verify: generate temp fixture, refusal behavior, CLI typecheck/tests.
6. Run adoption proof -> verify: generated fixture imports SDK and docs commands resolve.
7. Final skeptic audit -> verify: no high blocker remains; deferred risks have explicit follow-up.

## Risks

- Public plugin routes can weaken tenant isolation -> mitigation: only allow namespaced public plugin paths and test tenant-scoped mount behavior.
- Plugin route registration may race startup or reload state -> mitigation: keep startup plugin load awaited and test reload behavior.
- SDK package may look public before publish process is ready -> mitigation: keep `private: true` until pack artifact and docs are correct; mark publish as manual release step.
- CLI can overpromise a complete app -> mitigation: first template must generate only verified files and fail loudly for missing Cloudflare deploy prerequisites.
- Generated starter can drift from root docs -> mitigation: add docs/script reference check against `package.json`.
- Full root checks may be polluted by unrelated dirty work -> mitigation: run focused checks first, then full `check:all` only when worktree scope is clean enough.

## Completion Criteria

- `@edgecms/plugin-sdk` has build output, package metadata, README, and pack artifact check.
- Trusted public plugin routes are supported only under an explicit safe namespace with tests.
- Form Capture sample is no longer blocked on route namespace, or remains explicitly deferred with proof.
- `create-edgecms-app` exists as a real workspace package and can generate a starter fixture.
- Generated fixture passes local validation without Cloudflare credentials.
- Public docs match current route/package behavior.
- Focused API/admin/CLI tests and typechecks pass.
- `git diff --check` passes for all touched files.
