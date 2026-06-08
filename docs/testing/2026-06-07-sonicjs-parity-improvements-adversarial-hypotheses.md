# SonicJS Parity Improvements Adversarial Hypotheses

Date: 2026-06-07
Owner: Skeptic
Plan: `docs/plans/2026-06-07-sonicjs-parity-improvements-implementation-plan.md`
Seed: `docs/adversarial-hypotheses/sonicjs-improvement-2026-06-07.md`

Question: How might this code break in production while happy-path tests still pass?

## Blocking Decision

First red-green cycle should use H1. Public plugin route safety is the highest-risk seam because `apps/api/src/plugins/plugin-loader.ts` currently classifies `/api/public/plugins/:pluginName` as a sandboxed route kind while `docs/public/sample-plugins.md` says public plugin routes are deferred. Do not add example public plugin routes or document them as usable until tenant, auth, route-prefix, and cache behavior have negative tests.

## H1: Public Plugin Routes Become A Tenant/Auth Escape Hatch

- hypothesis: Example plugins or SDK docs normalize public plugin routes before EdgeCMS has a reviewed public plugin namespace with tenant isolation, auth bypass prevention, cache safety, and error-shape rules.
- trigger: Worker B adds a sample plugin route under `/api/public/plugins/:pluginName` or docs describe form capture/revalidation public routes as available.
- expected wrong behavior: Happy-path plugin load tests pass, but plugin-owned public endpoints can serve or mutate cross-tenant data, bypass admin middleware, or expose unstable public behavior outside the tenant-scoped delivery contract.
- invariant that must hold: No public plugin route may be treated as release-ready unless it is tenant-scoped, rejects cross-tenant access, has explicit public/auth semantics, and cannot bypass the public delivery controller contract.
- test seam: `apps/api/src/plugins/plugin-loader.ts` route classification plus loader tests for `/api/public/plugins/:pluginName`, tenant-scoped route variants, unsafe route rejection, and sample plugin acceptance tests.
- priority: P0
- decision: selected and executed. `apps/api/src/tests/plugins/plugin-loader.test.ts` now asserts public plugin routes return 404 and are listed as blocked, even when mounted under a tenant route group. `apps/api/src/plugins/plugin-loader.ts` only accepts admin plugin route paths in this tranche. Public plugin examples remain deferred in docs.

## H2: SDK Types Drift From Runtime And Admin Status Shapes

- hypothesis: `@edgecms/plugin-sdk` compiles while runtime trusted catalog and admin plugin panel expect different names, route arrays, hook names, metadata fields, or status semantics.
- trigger: SDK types, `trusted-plugin-catalog.ts`, `plugin-loader.ts`, `plugins.controller.ts`, or `apps/admin/src/features/plugins/api.ts` change independently.
- expected wrong behavior: Plugin author examples typecheck against SDK, but runtime silently drops hooks, routes, fields, AI tools, or admin menu items; admin shows misleading loaded/blocked/disabled state.
- invariant that must hold: One fixture plugin must satisfy SDK types, load through trusted runtime, and return the same metadata/capability/status shape consumed by admin.
- test seam: SDK import/build test, trusted loader fixture, admin plugin API response test, and docs snippets compiled or checked against the SDK.
- priority: P1
- decision: require contract fixture before claiming SDK parity or publish-ready package shape.

## H3: Docs Overclaim A Shipped Starter Or Package Workflow

- hypothesis: Public docs borrow SonicJS create-app wording and imply `create-edgecms-app`, published packages, or npm install flows that do not exist.
- trigger: README, quickstart, plugin SDK docs, sample plugin docs, or starter template mention installable CLI/package behavior without a real command and passing acceptance check.
- expected wrong behavior: Adoption docs look complete, but new users follow impossible commands or believe package/runtime support is released.
- invariant that must hold: Every public setup claim maps to an existing repo command, file, route, or explicitly says deferred/checklist/private.
- test seam: docs claim scan for `create-edgecms-app`, `npm install @edgecms`, `bunx create`, marketplace wording, and package publish claims; link/path validation for referenced files.
- priority: P1
- decision: keep as release gate for Slice 1 and Slice 4. Defer only if scan output is attached to completion receipt.

## H4: Public Delivery Smoke Passes Without Proving Tenant, Locale, Draft, Cache, And Error Semantics

- hypothesis: Smoke only proves admin can create/publish/read one happy-path entry and misses cross-tenant misses, locale determinism, draft hiding, cache invalidation, and stable error shapes.
- trigger: Slice 5 extends smoke by reusing existing admin/public success path without adding negative and variant assertions.
- expected wrong behavior: `bun run smoke:e2e:local` passes while production frontend integrations see tenant bleed, stale published content, draft exposure, wrong locale fallback, or inconsistent errors.
- invariant that must hold: Public delivery proof must include tenant A cannot read tenant B, drafts are hidden, locale is deterministic, publish updates public cache behavior, and not-found/unauthorized error shape remains stable.
- test seam: `apps/admin/e2e/live-persisted.spec.ts`, `scripts/smoke-e2e.ts`, public route tests, and `docs/public/public-api.md` verification list.
- priority: P0
- decision: block completion if public delivery proof remains success-only.

## H5: Release Evidence Conflates Local Green With Deployed Proof

- hypothesis: Completion receipt states release-ready because local typecheck/tests/smoke pass, while deployed staging/production smoke was not run or failed due to Cloudflare binding drift.
- trigger: Slice 6 records proof after targeted local checks, or `check:all` passes, but no environment-specific smoke result is captured.
- expected wrong behavior: Tranche ships with unverified Worker bindings, stale migrations, missing secrets, or route behavior that differs under deployed Cloudflare runtime.
- invariant that must hold: Reports must separate local readiness, staging proof, and production proof; deployed signoff requires explicit deployed health and smoke command results.
- test seam: completion receipt, `bun run check:release`, staging/production smoke commands, Wrangler binding checks, and exact exit status notes.
- priority: P1
- decision: require wording guard in final receipt. Do not call this production-ready from local-only evidence.

## H6: Trusted Plugin Enable State Or Runtime Config Drifts Across Environments

- hypothesis: KV-backed enable state, manifest config, and trusted catalog names diverge across local, staging, and production.
- trigger: Plugin examples rely on default enabled state or docs omit runtime config/KV setup.
- expected wrong behavior: Local plugin panel shows loaded plugins, but deployed environment blocks, disables, or partially loads them; smoke still passes if it does not assert plugin status.
- invariant that must hold: Trusted plugin name, runtime manifest, KV enabled state, admin status, and docs setup must agree in every verified environment.
- test seam: plugin loader KV enable tests, `/api/admin/plugins` response tests, starter checklist plugin status check, and deployed smoke plugin status step if plugin parity is claimed.
- priority: P1
- decision: require at least local API/admin status assertion before claiming plugin adoption readiness.

## H7: Runtime Helper Sneaks Into Type-Only SDK Boundary

- hypothesis: To make examples convenient, SDK gains runtime helpers that import Elysia, Worker bindings, app schemas, or other API internals.
- trigger: `packages/plugin-sdk/src/index.ts` adds non-type runtime helpers or dependencies while docs still call SDK dependency-free/type-only.
- expected wrong behavior: Package builds locally but becomes coupled to Worker/runtime internals, breaks npm pack/import, or encourages plugins to run app-only code outside trusted loader.
- invariant that must hold: SDK remains dependency-free, app-runtime-free, and importable as built ESM; runtime loading and validation stay in `apps/api/src/plugins`.
- test seam: package import test, dependency/package.json check, static import scan for `apps/`, `elysia`, Worker bindings, and `@edgecms/schemas` runtime imports.
- priority: P1
- decision: block package-readiness claims if SDK imports app/runtime code.

## H8: Starter Checklist Masks Seed And Migration Preconditions

- hypothesis: Starter docs become a checklist, but referenced seed, migration, env, admin, tenant, plugin, and public-read preconditions are incomplete or order-dependent.
- trigger: Slice 4 updates `templates/starter` or quickstart without validating every referenced command and env var from a clean checkout.
- expected wrong behavior: Existing dev machine passes because state already exists, but a new adopter fails before first public read or plugin status check.
- invariant that must hold: Starter path must be reproducible from clean deps, local D1 migrations, smoke seed, admin/API startup, public read, media upload, and plugin status check.
- test seam: docs link/path check, command existence check, seed env validation, and one clean local-live smoke receipt.
- priority: P2
- decision: defer full clean-room proof if time-boxed, but do not mark starter as CLI-ready.

## H9: Route Prefix Tests Miss Path Traversal And Encoded Prefix Variants

- hypothesis: Route namespace tests cover plain unsafe paths but miss double slashes, encoded segments, similar prefixes, mixed admin/public routes, or route apps that register nested paths after probing.
- trigger: Example routes use dynamic plugin names or Elysia route composition that produces multiple paths.
- expected wrong behavior: Loader accepts route names because one probed path is safe or because encoded/similar prefix variants pass string checks.
- invariant that must hold: Every route path from a factory must resolve under the exact allowed namespace for that plugin name, with no encoded or similar-prefix escape.
- test seam: plugin loader route factory tests with `//`, `%2f`, `/api/admin/plugins/${name}-evil`, mixed safe/unsafe routes, and factory throw cases.
- priority: P1
- decision: pair with H1 when route-safety work starts.

## H10: SonicJS Positioning Creates Feature Parity Promises Without Acceptance Proof

- hypothesis: Comparison docs imply EdgeCMS has SonicJS-level extension maturity because examples/docs exist, even if package publication, starter creation, marketplace, and public plugin routes remain deferred.
- trigger: README or comparison roadmap changes from "adoption tranche" language to parity/completion language.
- expected wrong behavior: Stakeholders treat docs as release proof, deprioritize missing contract tests, and ship incomplete extension surfaces.
- invariant that must hold: Positioning must distinguish current shipped capability, local-only/private package status, deferred features, and proof commands.
- test seam: copy scan plus manual review of README and comparison roadmap claims against completion criteria and command receipts.
- priority: P2
- decision: keep as release_critic copy gate; not first red-green unless docs become externally published in this tranche.
