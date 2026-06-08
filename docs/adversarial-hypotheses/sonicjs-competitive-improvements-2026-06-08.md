# SonicJS Competitive Improvements Adversarial Hypotheses

Date: 2026-06-08
Owner: Skeptic
Plan: `docs/plans/2026-06-08-sonicjs-competitive-improvements-implementation-plan.md`

Question: How might this code break in production while happy-path tests still pass?

## Blocking Decision

First red-green cycles should prioritize H1, H2, and H3. These guard the highest-risk surfaces in the plan: public adoption claims, trusted plugin route safety, and tenant-scoped public delivery. Do not claim SonicJS parity for starter, plugin, or public delivery work until the relevant negative tests and claim scans pass.

## H1: Starter Works Only Inside The Monorepo

- hypothesis: `create-edgecms-app` copies a starter that validates only when run from this monorepo because workspace links, local paths, or inherited dependencies mask missing package metadata.
- trigger: Starter CLI is tested against `templates/starter` in place or a generated directory still resolves dependencies from the repo root.
- expected wrong behavior: Package tests pass locally, but a new user cannot install or validate the generated project from a clean external directory.
- invariant that must hold: Generated projects must be self-contained enough to run documented validation without relying on parent repo state or unpublished package claims.
- test seam: `packages/create-app/src/index.test.ts` external temp-dir generation plus generated `package.json`, `.env.example`, and `bun run validate` command checks.
- priority: P1
- decision: executed by Worker A. `packages/create-app/src/index.test.ts`, generated temp starter validation, `bun install`, `bun run validate`, and `bun run seed:smoke` passed without changing private package status wording.

## H2: Docs Overclaim Public Install Or NPM Availability

- hypothesis: Docs borrow SonicJS-style `npx create-sonicjs` language and imply `create-edgecms-app`, `@edgecms/plugin-sdk`, or generated starters are published externally.
- trigger: README, quickstart, starter docs, package README, plugin docs, or comparison docs mention public install, `bunx`, npm, marketplace, or plugin package readiness without explicit private/deferred wording.
- expected wrong behavior: Adoption docs look competitive but send users to impossible commands or unsupported packages.
- invariant that must hold: Every public setup claim maps to a repo-local command, an existing file, or explicit private/deferred status.
- test seam: docs claim scan across `README.md`, `docs/public`, `templates/starter`, `packages/create-app`, `packages/plugin-sdk`, and `docs/comparisons`.
- priority: P1
- decision: executed as contextual claim scan. Matches were limited to deferred/guardrail wording: local/deployed proof separation, deferred untrusted plugin sandboxing, and starter "Do not add marketplace/runtime upload" language.

## H3: Trusted Plugin Routes Become Tenant/Auth Escape Hatches

- hypothesis: Example plugin routes or SDK docs normalize public plugin routes before EdgeCMS has tenant isolation, auth policy, cache behavior, and route-prefix tests.
- trigger: Worker adds `/api/public/plugins/*`, tenant-public plugin paths, or docs describe Form Capture public routes as available.
- expected wrong behavior: Plugin load tests pass, but plugin-owned routes can bypass admin middleware or the tenant-scoped public delivery contract.
- invariant that must hold: This tranche only accepts plugin routes under `/api/admin/plugins/:pluginName/*`; public plugin routes remain deferred.
- test seam: `apps/api/src/plugins/plugin-loader.ts`, `apps/api/src/tests/plugins/plugin-loader.test.ts`, plugin controller tests, and docs scan for public plugin route claims.
- priority: P0
- decision: executed by Worker B. Preview Revalidation plugin routes stay under `/api/admin/plugins/preview-revalidation/*`; public plugin route support remains deferred and plugin tests passed.

## H4: SDK Types Drift From Runtime And Admin Status Shapes

- hypothesis: `@edgecms/plugin-sdk` compiles while trusted catalog, runtime loader, controller response, and admin plugin panel expect different fields or status semantics.
- trigger: SDK interfaces, `trusted-plugin-catalog.ts`, `plugin-loader.ts`, `plugins.controller.ts`, or `apps/admin/src/features/plugins/api.ts` change independently.
- expected wrong behavior: Plugin examples typecheck but runtime silently drops hooks, fields, AI tools, routes, or admin menu metadata.
- invariant that must hold: At least one fixture plugin must satisfy SDK types, load through trusted runtime, and produce the metadata/status shape consumed by admin.
- test seam: SDK package check, trusted loader fixture, plugin controller response tests, and admin plugin API tests.
- priority: P1
- decision: executed by Worker B. SDK check, plugin loader/controller tests, admin plugin API tests, and example plugin typecheck passed.

## H5: Public Delivery Smoke Misses Negative Semantics

- hypothesis: Smoke proves one published entry can be read but misses tenant bleed, draft exposure, archived content, locale mismatch, stale cache, and error shape stability.
- trigger: Public DX work adds success examples or webhook revalidation without negative public route tests.
- expected wrong behavior: Local smoke passes while production frontend integrations receive wrong tenant content, drafts, stale entries, or unstable errors.
- invariant that must hold: Public delivery proof covers tenant isolation, locale determinism, published-only filtering, cache behavior, and error shape.
- test seam: `apps/api/src/tests/public`, `apps/api/src/public`, `scripts/smoke-e2e.ts`, and `docs/public/public-api.md` verification list.
- priority: P0
- decision: executed by Worker C. Public status filters now only allow `published`; draft-status rejection is covered before snapshot lookup; focused public/webhook tests and local smoke passed.

## H6: Revalidation Sends Secrets To Untrusted URLs

- hypothesis: Preview or revalidation examples sign outbound requests but do not constrain destinations or keep secrets server-side.
- trigger: Preview Revalidation plugin or webhook docs accept arbitrary URLs, expose secrets in browser examples, or skip dry-run validation.
- expected wrong behavior: Publish events leak signing secrets or allow SSRF-like revalidation calls while happy-path webhook tests pass.
- invariant that must hold: Revalidation secrets remain server-side, destination policy rejects unsafe URLs, and dry-run can validate without sending secrets.
- test seam: `apps/api/src/webhooks/webhook-destination-policy.ts`, webhook delivery tests, preview/revalidation docs, and plugin example tests.
- priority: P1
- decision: executed by Workers B/C. Revalidation dry-run validates signing/destination behavior without outbound fetch, and Preview Revalidation remains an admin-only trusted plugin proof.

## H7: Autosave Or Duplicate Entry Causes Data Loss

- hypothesis: Editorial parity work adds autosave, draft recovery, or duplication without conflict/version semantics.
- trigger: Entry form writes while another session has newer data, or duplicate entry copies slug, published status, schedule, or version state.
- expected wrong behavior: Happy-path entry tests pass, but editors lose changes or accidentally publish duplicated content.
- invariant that must hold: Autosave must not overwrite newer server versions silently, and duplicates must be draft copies with unique slug and no inherited schedule.
- test seam: `apps/admin/src/features/entries`, `apps/api/src/commands/handlers`, `apps/api/src/versioning`, and scheduling handler tests.
- priority: P1
- decision: partially executed. Added `apps/api/src/tests/entries/entries-duplicate.test.ts` coverage proving duplicated scheduled entries become draft copies and do not inherit `publishAt` or `unpublishAt`. Broader autosave/conflict behavior remains deferred until that feature is actively implemented.

## H8: Performance Proof Measures The Wrong Thing

- hypothesis: Benchmark script measures admin/Vite, warm local cache, or test doubles instead of tenant-scoped public delivery through the Worker path.
- trigger: Perf proof uses `localhost` routes without route validation, omits cache state, or reports only average latency.
- expected wrong behavior: Release docs claim edge performance while public delivery p95 under deployed Worker remains unknown.
- invariant that must hold: Timing output must state target URL, route, cache mode when known, sample count, p50, p95, and whether proof is local or deployed.
- test seam: `scripts` timing aggregation tests, `apps/api/src/observability/performance-goals.ts`, package scripts, and docs wording.
- priority: P1
- decision: executed by Worker E. Public-read perf script reports local/deployed modes separately and `check:release` verifies wiring only. Actual local/deployed benchmark execution remains manual because it needs a running Worker or operator URL plus published path.

## H9: Release Evidence Conflates Local And Deployed Proof

- hypothesis: Completion report says release-ready because local checks pass, while staging/production Worker smoke was not run.
- trigger: Final receipt omits environment name, URL, command, or blocker for remote checks.
- expected wrong behavior: Stakeholders treat local proof as deployed proof and miss binding, migration, secret, or route drift.
- invariant that must hold: Reports separate local readiness, staging proof, and production proof. Deployed signoff requires explicit deployed smoke results.
- test seam: final receipt, `bun run check:release`, `smoke:e2e:staging`, `smoke:e2e:production`, and docs release notes.
- priority: P1
- decision: release-reporting gate for Slice 6. Final receipt must not call this deployed proof because staging/production smoke and perf were not run in this session.

## H10: Comparison Copy Claims SonicJS Parity Before Acceptance Proof

- hypothesis: Comparison docs imply EdgeCMS matches SonicJS adoption or extension maturity because plan/docs exist, even while npm publish, public starter, marketplace, and untrusted plugins remain deferred.
- trigger: README or comparison wording changes from "local proof", "private", or "deferred" to "published", "production-ready", or "parity" without receipts.
- expected wrong behavior: Roadmap turns into marketing copy and masks incomplete extension surfaces.
- invariant that must hold: Positioning must distinguish shipped behavior, local/private proof, deferred features, and verification commands.
- test seam: docs claim scan plus manual review of `README.md`, `docs/public`, and `docs/comparisons`.
- priority: P2
- decision: executed as copy gate. Claim scan produced only contextual deferred/guardrail matches, not unsupported public-install, marketplace, sandboxing, or deployed-proof claims.
