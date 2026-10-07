# EdgeCMS implementation plan for a Flash coding model

Date: 2026-09-11. Source baseline: `52af677b44cc33dcbdde2ff68e75fd379ba94f87`.

Status: **Plan written; all implementation cards queued.** Default first card: **F01**.

“Flash” identifies the coding model executing this plan. This work does not select or change EdgeCMS's application AI provider.

Sources: [gap plan](2026-09-11-headless-cms-gap-implementation-plan.md), [proposed architecture](../adr/2026-09-11-modular-composable-edgecms.md), [benchmark and evidence](../comparisons/2026-09-11-headless-cms-benchmark.md), and [existing architecture decisions](../architecture-decisions.md). This companion decomposes their 18 gaps into 25 execution cards. It preserves the existing decisions and the new ADR's Proposed status.

## 1. Execution contract

Implement one card, or one explicitly named child of a larger card, per dispatch. A request to execute a sequence permits continuing after each verified card; it does not require a new permission question for routine local work. Writing this plan has not started that sequence.

Read this contract, the selected card, its referenced source files, and its prerequisite receipt. Do not repeatedly load the full benchmark, historical 500-candidate board or unrelated modules. Use `rg` to find a symbol's immediate callers when a change requires it.

Before editing, record the goal, exact allowed files, excluded surfaces, first failure hypothesis and acceptance commands. Paths marked **NEW** are proposed files, not existing checks. A card with a **contract gate** requires the listed decisions and finite file list to be recorded first. The authorized lead/reviewer can resolve these from code evidence; the gate is not an automatic request for more user permission.

Keep Elysia/Eden, React, Bun, Drizzle and the Cloudflare default. Preserve tenant admission, authorization, route shapes, offline semantics, publication visibility, audit history and ArkType/TypeBox coexistence. Do not add a new HTTP framework, generic provider framework, service-per-feature split or arbitrary plugin installer while executing a card.

Preserve pre-existing dirty work. At this baseline the benchmark, proposed ADR and gap plan are untracked, and `docs/architecture-decisions.md` is modified. They are input documents, not disposable output. Do not reset, stash, clean, stage or commit them as a side effect. Commit, push, deploy, publish and remote mutation require the corresponding task authorization; a plan alone does not perform them.

## 2. Repeatable work cycle

1. **Check the starting state.** Run the following from the repository root. Record the actual revision and runtime; do not assume they still equal this plan's baseline.

   ```sh
   git status --short
   git rev-parse HEAD
   bun --version
   ```

2. **Bound the change.** Read the card and current symbols. Run its narrow existing check once. If the behavior is already fixed, record current proof and skip the obsolete edit. A changed revision needs focused revalidation, not a new competitor research project.
3. **Prove the failure.** Reuse an existing failing behavior test where sufficient. For risky work, save a concrete hypothesis and add one test that fails for the intended reason. Import/configuration errors are not proof of a business-rule failure.
4. **Make the smallest change.** Keep one behavior under review. Aim for no more than three implementation files plus tests per child dispatch; split a broader migration into named children instead of changing unrelated modules.
5. **Verify and review.** Run the card's checks and the applicable type/build gates. Inspect the scoped diff. For high-risk changes use the relevant critics from the [skepticism playbook](../Agentic_Skepticism_Playbook.md), the [Worker playbook](../Cloudflare_Worker_Optimization_Playbook.md), and [repo lessons](../Subagents_Self_Learning_Memory.md). An unresolved High finding blocks the affected capability.
6. **Write the receipt.** State files, commands, exit statuses, behavior proof, review outcome and remaining limits. A failing check must be reproduced/classified, never skipped or weakened to obtain green output. After a deterministic tool failure, inspect its cause before another attempt.

Use a proposed `docs/reviews/2026-09-11-headless-cms-flash-execution.md` for the execution ledger when implementation actually begins. For risky cards, use `docs/adversarial-hypotheses/flash-FNN-YYYY-MM-DD.md`, substituting the selected card and execution date. These documentation files are allowed alongside the selected card's code; they do not permit editing global memory or the historical goal board.

Ledger states: `queued`, `active`, `blocked`, `done`. `done` means the card's declared acceptance tier is proven. Track product release readiness separately. Record the base SHA and scoped diff when uncommitted; record a commit SHA only after one exists.

## 3. Baseline facts and traps

The prior [verification receipt](2026-09-11-headless-cms-gap-implementation-plan.md#planning-verification-receipt) records 19 passing and one failing helper/starter test, plus two API benchmark failures before timing. Those results were produced during the earlier benchmark task, not rerun while writing this companion.

Current source was inspected for the following boundaries:

| Boundary | Existing behavior | Instruction for implementation |
| --- | --- | --- |
| Asset benchmark mock | The real service exports `DEFAULT_ASSET_UPLOAD_MAX_BYTES`; the benchmark mock only supplies `assetsService`. | Repair the mock before interpreting timing failures. |
| Public response | `public.controller.ts` returns `result.data.payload`, not the service's internal success wrapper. | Validate actual detail/list/singleton shapes. Do not require an invented `success` or public `tenantId` property. |
| Timing evaluation | Empty helper input can produce zero p95; the harness's `overBudget` uses the median. | Fix evaluation and label semantics explicitly; do not silently redefine every percentile helper. |
| Starter dependencies | Root template uses `@types/bun: latest`; package/CI declare Bun 1.3.2. | Diagnose and qualify exact versions; the prior local Bun 1.4.0 result does not prove CI compatibility. |
| Starter copies | `packages/create-app/scripts/prepare-pack.ts` copies `templates/starter/` into the package. | Edit the root template and regenerate its bundled copy. |
| Application factory | `createApp()` already exists; plugin arrays, metrics and bootstrap work remain module-scoped. | Refactor the existing boundary; adding a second unused factory does not complete isolation. |
| Collection config | `generateCollectionConfigExport`, `buildCollectionConfigExportPayload` and `previewCollectionConfigImport` already exist. | Reuse them; verify the missing ownership/revision behavior before adding another diff implementation. |
| AI operations | Import apply reuses stored commands/hash; generic generation/execution does not have the same receipt boundary. | Reuse the precedent, and test the generic route separately. |

## 4. Dispatch map

The dependency column is an implementation ordering constraint. All rows remain queued. Contract-gated cards are not permission to invent missing storage, protocol or deployment semantics.

| Card | Parent / gaps | Dependency | Result |
| --- | --- | --- | --- |
| F01 | T01 / G03 | None | Runnable API benchmark fixture. |
| F02 | T01 / G03 | F01 | Public-content response validation. |
| F03 | T01 / G03 | F02 | Honest samples, budgets and proof labels. |
| F04 | T02a / G02 | None | Actionable starter typecheck diagnostics. |
| F05 | T02a / G02 | F04 | Reproducible starter dependency graph. |
| F06 | T03 / G05 | F03 | Independent plugin runtime instances. |
| F07 | T03 / G05 | F06 | Explicit bootstrap and isolated app composition. |
| F08 | T02b / G07 | F07 | Real packaged runtime and typed consumer. |
| F09 | T02b / G01 | F05, F08 | Generated Worker and admin run the CMS. |
| F10 | T02c / G01, G07 | F09 | First publish and persistence outside the monorepo. |
| F11 | T04 / G06 | F06 | One SDK/internal plugin contract. |
| F12 | T04 / G06 | F07, F11 | Deterministic trusted-plugin admission. |
| F13 | T05a / G10 | None; contract gate | Durable preview receipt definition and storage. |
| F14 | T05a / G10 | F13 | Generic AI executes stored reviewed commands. |
| F15 | T05b / G11 | F14; commit-boundary gate | Durable retry and effect recovery. |
| F16 | T05c / G12 | F12, F14, F15 | Permission-scoped agent adapter. |
| F17 | T06a / G08 | F10, F12 | One complete custom-field journey. |
| F18 | T06b / G09 | F17; ownership gate | Managed-schema promotion. |
| F19 | T06c / G15 | F10 | Measured editorial improvement. |
| F20 | T07a / G04 | F03, F10; experiment gate | Controlled valid-content load evidence. |
| F21 | T07b / G13 | F20; visibility gate | One measured public-read optimization. |
| F22 | T07c / G14 | F20; consistency gate | D1 session qualification. |
| F23 | T08 / G16 | F10 and gates for released features | Reproducible release and upgrade rehearsal. |
| F24 | T09 / G17 | F15, F23 | Recovery, replay and bounded usage evidence. |
| F25 | T10 / G18 | F07, F23 and an actual hosting need | Container portability decision. |

Default first sequence: **F01 → F02 → F03 → F04 → F05**. Then select the first dependency-ready card. F13/F14 may be prioritized before further agent work. Agent-write expansion waits for F14/F15; MCP availability is not a substitute for these gates.

## 5. Ready, bounded foundation cards

### F01 — Repair the API benchmark mock

**Read:** `apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts` at the asset-service `mock.module`, and `apps/api/src/assets/assets.service.ts` at `DEFAULT_ASSET_UPLOAD_MAX_BYTES`.

**Write:** only `apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts` and the execution receipt.

**Do:** run C01; expose the missing named constant from the mock with the value verified in the real module. Avoid importing the entire real service into its own mock callback. Preserve all existing route and response assertions. If the next failure identifies another missing mocked export, inspect that exact import before changing the same fixture.

**Accept:** both existing benchmark tests execute beyond module loading and pass their assertions. A timing-budget warning must be reported as such; it is not proof that the performance goal passed. No additional test is needed merely to assert that a constant was copied.

**Verify:** C01. **Stop/rollback:** any necessary production-service edit is a different card. Revert only this fixture edit if it changes the behavior being benchmarked.

### F02 — Reject fast but incorrect public responses

**Read:** `scripts/public-read-performance.ts`, its test, `apps/api/src/public/public.controller.ts`, and relevant public-service tests for the real payload shape.

**Write:** `scripts/public-read-performance.ts` and `scripts/public-read-performance.test.ts` only.

**Do:** extract a testable request-timing boundary with injected fetch and a required workload validator. Validate status, JSON media type, decoding and the route-specific expected result. Use known fixture IDs and a tenant-specific public marker when tenant identity is not returned. A valid expected empty list must pass; an unexpected empty list must fail. Reject redirects to an unintended endpoint. Apply the same checks to warmup and measured responses.

**First failing test:** HTTP 200 with HTML is rejected. Add wrong-entry/wrong-tenant fixture, malformed JSON, business-error payload, unexpected redirect and valid detail/list cases. Test the exported runner so an unused validation helper cannot satisfy the card. Read the response body once; keep validation overhead separately identifiable from response transfer time.

**Accept:** only the configured business result contributes a valid timing sample. Existing CLI flags remain usable; missing workload expectations must not silently produce a valid-content claim. Freeze any added configuration names in this card before editing.

**Verify:** C02. **Stop/rollback:** do not modify the public API to fit the benchmark. Revert this script/test patch if correct published payloads are rejected.

### F03 — Separate sample validity, latency targets and deployment evidence

**Read/write:** the two F02 files; `apps/api/src/tests/benchmarks/benchmark-harness.ts`; its existing callers. Add **NEW** `apps/api/src/tests/benchmarks/benchmark-harness.test.ts` for deterministic evaluation cases. Split script and in-process changes into two child dispatches if needed.

**Do:** reject empty or non-finite measured durations at evaluation; retain general helper behavior where callers require it. Expose separately named median and p95 budget outcomes without silently changing the legacy `overBudget` meaning. Record attempted/completed/valid/failed counts and bounded request timeouts; failed results cannot disappear from the receipt. Separate a requested `remote` mode from verified deployment identity. Keep compatibility/deprecation behavior explicit for existing receipt consumers.

**First failing cases:** empty samples cannot pass; a low median with a high p95 cannot be described as a p95 pass; a timeout is a recorded failure. A remote-mode helper supplied only a URL cannot establish deployment verification. Preserve the current 50/100 ms goals as scoped targets.

**Accept:** aggregate results reconcile to observed requests, full-body response timing remains defined, and legacy/local/deployed evidence is not conflated. No RPS or Worker-CPU conclusion from in-process timings.

**Verify:** C01, C02 and the new test's direct invocation after creation. **Stop/rollback:** do not raise thresholds to pass; roll back schema changes through an explicit compatible receipt shape.

### F04 — Make generated-starter failures diagnosable

**Read/write:** `packages/create-app/src/index.test.ts`, particularly `typechecks generated starter workspaces`.

**Do:** preserve the fresh-directory install/typecheck behavior. Include the failed child command, working directory, exit status and sanitized stdout/stderr in assertion errors. Distinguish install failure from API/admin TypeScript failure. Do not print environment secrets or remove temporary-directory cleanup.

**Accept:** the existing failing check identifies its declaration errors instead of only reporting `expected 0, received 2`. This diagnostics card can be done while the separately owned dependency failure remains open; it must not label the full suite green.

**Verify:** C03; inspect the diagnostic output. **Stop/rollback:** no dependency, generated config or application edits. Remove only the diagnostic change if it masks the original failure.

### F05 — Qualify and pin starter dependencies

**Read:** `templates/starter/package.json`, both template workspace tsconfigs, `packages/create-app/scripts/prepare-pack.ts`, root `package.json`, and CI's Bun selection.

**Write:** `templates/starter/package.json`, a template lockfile if the chosen reproducibility approach needs one, narrowly required template type configuration, and the regenerated package template. Amend the generator's exact package allowlist/test only if it must include the lockfile. Freeze that finite list before editing.

**Do:** reproduce F04 in a fresh consumer. Record resolved TypeScript, Bun declarations, transitive Node declarations and runtime versions. Select a demonstrably compatible exact dependency graph; do not guess a version from this document. Prove a second fresh install resolves that graph. Regenerate using C04. Run C03 under the declared runtime and any additionally supported runtime; use an isolated toolchain rather than replacing the user's global Bun.

**Accept:** both generated workspaces typecheck and package checks pass. No `skipLibCheck`, `@ts-ignore`, removed typechecks or altered CI runtime solely to conceal the failure. A missing supported runtime leaves that matrix row unverified.

**Verify:** C03, C04, C05. **Stop/rollback:** root app lockfile/dependency upgrades are outside this card unless independently required and explicitly scoped. Restore the prior template graph and regenerate on rollback.

## 6. Composition, packaging and extension cards

### F06 — Give each app its own plugin runtime

**Contract gate:** record one factory-owned object containing hooks, loaded metadata, AI tools, fields and route factories; define how legacy singleton exports delegate during migration. Freeze the immediate callers before modifying them.

**Read/write:** `apps/api/src/plugins/plugin-registry.ts`, `plugin-loader.ts`, and their tests; then migrate only the caller named in each child dispatch. Existing symbols are `pluginRegistry`, `loadPlugins`, `reloadConfiguredPlugins`, `getLoadedPlugins` and `createLoadedPluginRoutesController`. A factory name is a new API, not an existing export.

**Do:** first isolate registry construction; next move the loader's four module-scoped arrays into instance-owned state; finally thread the owner into consumers. Preserve hook order, timeouts and admin-only route rules.

**First failing case:** load app B with a different plugin and prove app A's hooks, metadata and fields remain intact after B reloads or clears. Invoke both apps' consumers; testing two unused factory objects is insufficient.

**Accept/verify:** C06, C07 and targeted new isolation tests. **Stop/rollback:** any global current-tenant/actor workaround fails the card. Keep compatibility entry points until every migrated caller passes.

### F07 — Move bootstrap work behind the application boundary

**Contract gate:** list immutable configuration, per-app dependencies and per-request actor/tenant/binding access. Name the lifecycle owner of startup validation, webhook initialization and cache warming. Request-external binding I/O needs a verified runtime path.

**Read/write:** `apps/api/src/app.ts`, `main.ts`, `contract.ts`, `apps/api/src/observability/metrics.ts`, app contract tests and finite direct callers. Split into startup extraction, metric isolation and one consumer migration per child. Proposed helpers under `apps/api/src/runtime/` require exact filenames in the child scope.

**Do:** preserve the existing `createApp()` compatibility path and Eden route typing. Remove side effects from imports used by tests/consumers; bootstrap through the Worker entry. Thread per-instance registry and metric sinks through real calls. Scope actor and tenant to the request. Do not claim an optional module is excluded if its code still enters the bundle.

**First failing cases:** importing the consumer contract performs no binding I/O; app B cannot replace app A's metric sink; concurrent tenant requests keep their own scope. Exercise actual global/tenant route aliases and initialization count.

**Accept/verify:** C01, C06–C09; new isolated-app tests and local Worker smoke for the changed runtime boundary. **Stop/rollback:** stop on route/auth drift; roll back the individual migration through the compatibility path.

### F08 — Export a runtime a real consumer can use

**Contract gate:** write the minimum package exports, build output, environment input and admin asset contract; specify the exact proposed package path. Keep security/command ownership in the existing services. A new package per feature is outside scope.

**Read:** F07 composition, `apps/api/src/contract.ts`, package manifests and `packages/create-app/`. **Write:** only the frozen runtime-package files, required workspace wiring, and consumer contract test. One export family per child dispatch.

**Do:** package actual runtime code and type declarations, then import it from a temporary project outside the repository. Resolve dependencies without workspace aliases or source-folder fallbacks. Prove a real HTTP handler, preserved Eden types and a rejected invalid request.

**Accept/verify:** C05, C07, C08 and **NEW** packed-consumer checks added with explicit invocations. Package dry-run file listings alone cannot close this card.

**Stop/rollback:** no registry publication, duplicated auth engine or whole-monorepo template copy. Preserve existing exports while reverting the new consumer boundary if qualification fails.

### F09 — Replace the starter stubs with real Worker/admin wiring

**Contract gate:** record the starter's minimal features, required/optional bindings, local database location, environment examples and the runtime package selected in F08.

**Read/write:** source `templates/starter/`, generator copy/package tests, and regenerated `packages/create-app/templates/starter/`. Freeze the actual new Worker, admin and config files before editing; implement Worker wiring before the admin child task.

**Do:** replace route-name and boot-message modules with the packaged CMS. Add real local/build entry points and safe binding placeholders. Basic authoring must not require optional AI secrets. Report missing core setup clearly. Keep migrations local to the generated disposable application.

**Accept/verify:** C03–C05; **NEW** generated-process smoke starts both surfaces and obtains expected CMS JSON and admin UI. No validation based only on printed readiness or a JSON seed artifact.

**Stop/rollback:** never embed existing account IDs, resources or credentials. Revert source templates and regenerate, preserving generated user content outside the test-owned directory.

### F10 — Prove the consumer's first publish and restart

**Read:** F09 output and existing smoke/Playwright patterns. **Write:** one packed-consumer integration test plus its narrow helper/scripts and documentation. Freeze exact new paths and invocations first.

**Do:** install the packed application outside the monorepo, launch real local processes with disposable bindings, and complete login → tenant → collection → entry → publish → correct public read. Stop/restart those processes using the same local storage and read the same persisted entry again. Check that a draft and a second tenant's entry stay unavailable through the tested public path.

**Accept:** real browser, HTTP and persistence receipts identify the package and fixture. The test must fail on a blank admin, scaffold-only process or wrong content. Run teardown only against resources created by the test.

**Verify:** C03, C05, the new consumer journey; C09 where the repository build changes. **Stop/rollback:** no remote seed, simulated publication flag or fixture-file substitute. Revert only the harness/wiring changes on failure.

### F11 — Share the SDK and internal plugin contract

**Read/write:** `packages/plugin-sdk/src/index.ts`, `apps/api/src/plugins/trusted-plugin-catalog.ts`, `plugin-hooks.ts`, `plugin-loader.ts` and direct type consumers. Freeze one contract family per child: hooks, metadata, fields, then routes/tools.

**Do:** consolidate duplicate shapes while retaining compatibility exports. Preserve current hook semantics and admin route restrictions. Compile one consumer plugin against the packed SDK and the runtime admission boundary; a type alias that the loader never consumes is insufficient.

**Accept/verify:** C05–C07 and the new consumer contract check. Built-in plugin behavior and route tests remain unchanged.

**Stop/rollback:** avoid broad `any` casts to reconcile incompatible definitions. Return to the prior compatibility alias until the actual mismatch is resolved.

### F12 — Admit trusted plugins deterministically

**Contract gate:** freeze manifest fields, version-compatibility policy, dependency ordering, route/operation ownership and validation-hook versus post-commit behavior. Specify stable rejection codes and finite files in `apps/api/src/plugins/` and the SDK.

**Do:** add admission checks in order: duplicate ownership; missing/cyclic dependencies; incompatible core/SDK; missing required binding; unauthorized contribution. Test each before the next child. Compile trusted plugins at build time. Preserve existing enabled-plugin behavior unless an explicit compatibility change is part of the child contract.

**First failing cases:** duplicate route/operation owners are rejected; unresolved dependency is not silently ignored; a plugin cannot skip request authorization. Verify actual admitted routes, not metadata alone. A timeout is not malicious-code isolation.

**Accept/verify:** C05–C08 plus new manifest/consumer cases. **Stop/rollback:** no public plugin routes or downloaded executable code in this card. Disable the new manifest format through a compatibility adapter if admission regresses.

## 7. Agent and editorial cards

### F13 — Define and persist the reviewed intent

**Contract gate:** freeze the receipt schema, tenant/principal scope, canonical payload/hash, target versions, schema/policy revision, expiry, authorization policy, storage location and compatibility behavior. Identify actual D1-supported persistence primitives before naming a migration. Pure design/serialization can proceed before migration qualification.

**Read:** `apps/api/src/ai/imports.service.ts` at `dryRunSuggestionSet`/`applySuggestionSet`, `ai.service.ts`, shared command schemas, `apps/api/src/commands/commands.repository.ts`, and current schema/migration patterns. **Write:** only the frozen receipt schema/repository/test files; separate any migration into its own child with recovery evidence.

**Do:** reuse the stored-command precedent and validate stored data on read. Bind the receipt to authenticated identity, not supplied actor strings. Separate normalized business intent from volatile transport metadata. Test canonical hash stability, tamper rejection, expiry, wrong tenant/principal and persistence across a new service instance.

**Accept/verify:** C10, C11, C07 and new receipt/persistence checks. **Stop/rollback:** no in-memory-only approval proof or automatic schema destruction. Preserve old commands/audit data if rolling back code.

### F14 — Execute the exact previewed commands

**Read/write:** `apps/api/src/ai/ai.service.ts` at `executeGeneratedCommands`, `ai.controller.ts`, receipt operations from F13 and their tests. Freeze any API compatibility change before editing. Keep new write behavior disabled until its release gates pass.

**Do:** test a fake generator returning intent A first and B on the next call. Preview stores A; execution reads A and does not generate again. Recheck current permission, receipt expiry and relevant versions immediately before mutation. Reject changed/stale intent and provide a new-preview path. Preserve permitted preview audit writes while preventing content and external mutation effects during preview.

**Accept:** execution and the reviewed normalized payload match; the generic route has its own negative tests. Existing import hashes alone do not establish generic-route correctness. F15 remains required before retry-safe agent-write expansion.

**Verify:** C10, C11, C07 and new generic-AI cases. **Stop/rollback:** block writes on a receipt mismatch, permission drift or cross-tenant use; keep read/preview functionality available where safe.

### F15 — Make command retries and effects recoverable

**Contract gate:** specify the idempotency key scope, payload-conflict rule, durable operation states, concurrent-claim primitive, mutation/audit/result/effect commit boundary, crash recovery and partial-batch semantics. Prove the actual D1 atomicity mechanism. A unique key inserted before an independently committed mutation is not enough.

**Read/write:** `apps/api/src/commands/engine.ts`, `commands.repository.ts`, exactly identified affected handlers/schema, and webhook producer/consumer code. Split storage constraints, one command handler, persisted effects and replay into separate child scopes; do not migrate all commands at once.

**Do:** return the stored result for the same committed intent; reject key reuse with a different payload. Persist retryable effect intent and stable delivery IDs. Distinguish local durable deduplication from an external receiver's idempotency guarantee. Record partial batch results and supported resume behavior explicitly.

**First failing cases:** simultaneous duplicate requests, crash after commit/before response, crash during claim recovery, failed audit persistence, queue outage and redelivery. State/effect intent must stay consistent. External exactly-once effects are not promised when the receiver cannot deduplicate.

**Accept/verify:** C10, C11, C07 plus actual local-D1 concurrency/crash tests and targeted queue tests. **Stop/rollback:** no durable proof from a process-local map. Disable new write paths on unresolved consistency failures; never delete audit evidence to undo a code change.

### F16 — Add a narrow agent adapter

**Contract gate:** choose the supported MCP transport/version, authentication, permission-scoped discovery, operation schemas, cancellation, errors and quotas. Verify current official protocol/SDK documentation when implementing; this plan does not pin an unverified SDK. Freeze new adapter paths and tests.

**Do:** ship discovery/reads first, preview/receipt inspection second, and writes only after F14/F15. Route every tool through the same operation policy and command engine as HTTP. Test a forbidden tool, wrong-tenant receipt, malformed input and imported content that attempts to grant itself authority.

**Accept/verify:** C10, C11, C07 and **NEW** protocol/HTTP parity tests. Local unprivileged calls cannot acquire authority from `actor.source`. Discovery/logs omit private fields and secrets.

**Stop/rollback:** no raw SQL, arbitrary commands or parallel mutation engine. Disable the adapter's write capabilities independently on a regression.

### F17 — Complete one custom-field extension

**Contract gate:** define a descriptor joining validation, default, serialization, localization, editor renderer and export metadata; keep API and admin authority explicit.

**Read/write:** `apps/admin/src/features/entries/components/field-renderer.tsx`, `entry-form-schema.ts`, their direct helpers/tests, shared field contracts and SDK consumers. Freeze an API contract child before the admin child.

**Do:** use one real consumer-defined field through collection modeling → valid/invalid editor input → API validation → storage → reload → schema export. Reuse existing field semantics and intentional transport validators. Then characterize existing built-in fields before migrating another one.

**Accept/verify:** C06, C07, C12 and new consumer field tests. Both admin and API reject invalid input; public serialization follows the declared shape.

**Stop/rollback:** retain unknown/custom stored values during rollback; do not delete data or weaken validators to keep the UI rendering.

### F18 — Add explicit managed-schema ownership

**Contract gate:** define ownership transfer, canonical revision/hash rules, ordered-field semantics, conflict codes and permitted compatible changes. Physical data migrations are a separate reviewed operation.

**Read/write:** collection config export/import-preview helpers, collection service/repository, shared definitions and collection form/tests; freeze each child's exact files. Reuse `previewCollectionConfigImport` rather than adding a second disconnected preview.

**Do:** implement canonical revision comparison first, server-enforced managed ownership second, and the admin diff/conflict flow third. Reject direct API edits to a Git-managed definition as well as UI edits. Compare normalized equivalent definitions while preserving meaningful array/field order. Preview incompatible removal and concurrent changes without dropping content.

**Accept/verify:** C12, C07 and current collection-service tests plus new ownership cases. Export, preview and apply agree on the same revision.

**Stop/rollback:** no destructive apply on startup and no two competing schema owners. Keep runtime-managed collections unchanged; transfer ownership only through the defined operation.

### F19 — Improve an observed editorial task

**Read:** the existing entry/collection editor, versioning and conflict UI plus the June deepening plan. **Write:** only the selected task's components and tests after baseline observation.

**Do:** observe first publish, locale editing, media selection, live/draft distinction, rollback and offline conflict recovery. Record success, time, errors and assistance. Choose the largest demonstrated friction and implement one change. Verify keyboard focus, validation recovery, a narrow viewport and preservation of unsaved input.

**Accept:** the same task succeeds with the intended reduction in friction; labels distinguish queued, saved draft and published state. The parent's four-of-five/15-minute first-publish pilot is a proposed target, not a result. Synthetic/browser tests cannot substitute for representative user feedback.

**Verify:** C12, C13, C14 and a task observation receipt. **Stop/rollback:** no broad visual redesign; revert the selected interaction if it loses content or introduces inaccessible controls.

## 8. Measurement, release and operations cards

### F20 — Build the controlled load experiment

**Contract gate:** freeze route workloads, synthetic dataset/expected results, exact competitor versions, runtime resources, cache lanes, offered-load stages, failure limits and target authorization/budget. Reuse the benchmark protocol; do not launch load against vendor/public services.

**Read/write:** F02/F03 measurement code and a finite new load-harness/test/receipt file set. Implement local workload assertions before load generation, then qualify one deployment at a time.

**Do:** drive offered arrivals independently of response completion and reconcile offered, started, completed, valid, failed and dropped counts. Separate mock, local Worker, uncached deployment and CDN results. Capture p50/p95/p99, errors, bytes, binding usage, generator capacity and queue age. Use matched business payloads and settings across competitors.

**Accept/verify:** C02, C03 as relevant and **NEW** load-harness tests followed by explicitly scoped runs. Report variance and sample counts. A first request is not an established cold start; a target rate is not valid achieved throughput.

**Stop/rollback:** stop escalation at an experiment limit or visibility defect. Remove only test-owned data and processes. No comparative ranking without actual matched receipts.

### F21 — Optimize one measured public-read bottleneck

**Contract gate:** identify the measured function/cache cohort, expected binding-call reduction, permitted staleness and strict-withdrawal behavior. Keep tenant/locale/permission/content-generation dimensions explicit.

**Read/write:** only the measured functions in `apps/api/src/public/`, `cache/` or a proven query/relation dependency, with named tests. Freeze files before editing.

**Do:** test the publication/cache race first; then remove one repeated call, fix one query or bound one expensive expansion. Use a controlled slow cache fill racing publish/unpublish. Measure before/after with the same workload and confirm later fills cannot reintroduce forbidden content. Do not put critical committed audit/effect intent into best-effort background work.

**Accept/verify:** C15, C07 and the F20 experiment. A measured gain must retain correctness and agreed cost/tail-latency limits.

**Stop/rollback:** no HTTP-framework replacement or freshness weakening. Revert the isolated optimization if it lacks benefit or violates the visibility contract.

### F22 — Qualify session-aware D1 reads

**Contract gate:** name which operations may use replicas, which require primary/authoritative reads, and how bookmarks, new sessions, stale results and fallback behave. Verify the installed adapter against current official D1 documentation during the spike.

**Read/write:** `apps/api/src/database/db.ts`, one selected public-read consumer and new adapter/integration tests. Default behavior remains unchanged until qualification passes.

**Do:** prove read-after-write and required visibility using real runtime bindings, then measure the eligible cohort and capture serving-location metadata where available. Keep auth and immediate publication checks on the defined authoritative path. Add one adapter behavior per child dispatch.

**Accept/verify:** C15, C07, new session tests and a separately authorized regional measurement. Local mocks alone cannot demonstrate replica behavior.

**Stop/rollback:** no tenant sharding or primary-write scalability claim. Disable the optional session path if freshness cannot be established.

### F23 — Qualify artifacts, readiness and upgrades

**Contract gate:** freeze artifact identity, allowed environment differences, required/optional bindings, schema compatibility window and recovery procedure. Name exactly which completed capabilities the release includes.

**Read/write:** selected `.github/workflows/` files, `apps/api/wrangler.toml`, build/release scripts and `docs/deployment-runbook.md`. Split release-manifest checks, core readiness, and upgrade rehearsal into separate children.

**Do:** identify source, lockfile, API/plugin contract, admin hashes and migration revision in a release manifest. Verify promoted artifacts, or label/reverify environment-specific builds. Preserve existing health/admin smoke; required service failure cannot pass as harmless degradation. Rehearse old/new schema compatibility and rollback in a disposable environment.

**Accept/verify:** C16, C09, C17, configured smoke and explicitly authorized deployment/upgrade receipts. Code rollback and data recovery are separate operations. First qualify unified Worker/admin; separate admin hosting is an optional child requiring cookie/CORS/CSRF/contract tests.

**Stop/rollback:** no remote migration under this plan-only task. Do not deploy if current code cannot run against the proposed intermediate schema.

### F24 — Prove recovery, replay and usage controls

**Contract gate:** define backup scope, recovery objectives, restore target, event replay/deduplication, retention and tenant-budget actions. Exact operational commands must be verified and recorded before any remote action.

**Read/write:** narrowly selected existing `system/`, `observability/`, `webhooks/`, export/backup tooling and runbooks. Implement separate children: restore verification, effect inspection/replay, then usage/retention controls.

**Do:** restore a collection, entry/version and media references; verify permissions and public/private delivery afterwards. Re-deliver a persisted integration event without duplicating supported effects. Test quota exhaustion and retained operation evidence. Measure actual recovery time/point and compare with declared targets.

**Accept/verify:** C16, C17 as regression checks and **NEW** local fault/recovery checks plus an authorized disposable-environment restore receipt. A backup file or green unit suite is not restore proof.

**Stop/rollback:** no destructive cleanup of shared resources or deletion of audit evidence. Roll back optional reporting/enforcement independently of durable history.

### F25 — Decide whether container support is justified

**Contract gate:** document a real hosting requirement and one candidate production stack with database, cache, object storage, queue and scheduler behavior. This card may conclude with a justified deferral.

**Read:** qualified F07/F23 boundaries. **Write:** a bounded isolated adapter prototype and qualification receipt; no core-wide provider rewrite.

**Do:** exercise create/edit/publish/read, assets, retry, restart, authorization, scheduling and recovery against the candidate's real dependencies. Compare its supported behavior and operating cost with the qualified Cloudflare profile. Keep the same command and policy ownership.

**Accept/verify:** reuse F10/F15 consumer/operation checks; document new adapter-specific invocations and unsupported cases. A Docker wrapper around development emulation cannot establish production support.

**Stop/rollback:** stop the spike if provider branching spreads across business services. Record the decision and remove/retain only the isolated prototype within its agreed scope. No new hosting claim without its qualification evidence.

## 9. Existing command catalog

Run from `/Users/nanfengcheong/Projects/edgecms` unless the command or receipt explicitly selects a generated consumer. These commands were checked against current scripts/files while preparing the plan; their successful execution is not implied. Do not execute this entire table for every card.

| ID | Existing command | Evidence scope |
| --- | --- | --- |
| C01 | `bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts` | In-process route benchmark and manifest assertions. |
| C02 | `bun test scripts/public-read-performance.test.ts` | Probe helpers/runner as extended by the owning card. |
| C03 | `bun test packages/create-app/src/index.test.ts` | Generator/fresh starter; installs in temporary directories. |
| C04 | `bun run --filter create-edgecms-app prepack` | Regenerates the bundled template; this is a write operation. |
| C05 | `bun run check:package` | Generator package check and SDK checks; may trigger packaging/build hooks. |
| C06 | `bun test apps/api/src/tests/plugins/plugin-registry.test.ts apps/api/src/tests/plugins/plugin-loader.test.ts apps/api/src/tests/plugins/plugin-fields.test.ts` | Current plugin behavior. |
| C07 | `bun run check:types` | API/admin types; run package-specific checks when package code changes. |
| C08 | `bun test apps/api/src/tests/app.contract.test.ts` and separately `bun test apps/admin/src/lib/eden-contract.test.ts` | App and client contract tests; keep separate processes. |
| C09 | `bun run build` | Workspace build, not deployed behavior. |
| C10 | `bun test apps/api/src/tests/commands/engine.test.ts apps/api/src/tests/ai/imports.service.test.ts` | Command/import regression; new generic-AI paths need their own tests. |
| C11 | `bun run test:schemas` | Existing shared command-schema suite. |
| C12 | `bun test apps/admin/src/features/collections/components/collection-form.test.tsx apps/admin/src/features/collections/components/collection-config-export.test.ts` and separately `bun test apps/admin/src/features/entries/components/entry-form-schema.test.ts apps/admin/src/features/entries/components/entry-form.layout.test.tsx` | Existing collection/entry component checks. |
| C13 | `bun test apps/admin/src/features/sync/conflict-resolver.test.tsx` | Conflict-resolution behavior. |
| C14 | `bun run smoke:e2e:local` | Requires correctly configured isolated local services; inspect fixture behavior before running. |
| C15 | `bun test apps/api/src/tests/public/public.service.test.ts apps/api/src/tests/cache/cache-warming.test.ts` | Current public service/cache behavior. |
| C16 | `bun run check:release` | Existing release-readiness checks. |
| C17 | `bun run check:all` | Required full quality gate before a separately authorized push. |
| C18 | `bun run check:docs` and `git diff --check` | Public-doc checks and tracked-diff whitespace; new internal plans need scoped link validation too. |

For each **NEW** test/harness, record its exact path, invocation, fixtures and expected failure before implementation. Execute that invocation after the file exists. Do not claim a future command already ran or silently treat a missing test as success. An isolated rerun can diagnose suite pollution; it does not erase an unresolved failure of a required combined CI suite.

## 10. Receipt and handoff

Use this compact record after each executed card. Keep the evidence needed by the next model; omit copied tool transcripts and secrets.

```text
Card / child:
Status: queued | active | blocked | done
Base SHA / current SHA or scoped uncommitted diff:
Goal and exact changed files:
Prerequisites / frozen contract:
Initial failing behavior and command:
Fix and observed behavior:
Commands / exit statuses / test counts:
Browser or runtime evidence:
Critic findings and disposition:
Proof: local | packaged | CI | deployed | persisted | performance | usability
Not verified:
Rollback and residual risk:
Next eligible card or exact blocker:
```

Completion levels are additive, not interchangeable. Local tests do not prove a packed consumer; a packed consumer does not prove merge/CI or deployment; deployed health does not prove durable retries, recovery, throughput or usability. Each parent gap closes only when its mapped cards and required tiers have evidence.

### Copy-ready first dispatch

```text
Implement F01 only from
docs/plans/2026-09-11-headless-cms-flash-implementation-plan.md.
Read its execution contract, F01, AGENTS.md, and the two F01 source files.
Preserve all existing dirty files, including the benchmark, ADR and plans.
Reproduce the existing benchmark test failure, repair the missing named
export in the benchmark's asset-service mock, and rerun the same test.
Do not change production code, thresholds, routes, dependencies or APIs.
Report the changed file, exact test result, any budget warning, and blocker.
Write the execution receipt. Do not run F02 in this dispatch.
```

## 11. Validation of this planning deliverable

This task writes only this execution companion. The four preceding architecture/benchmark/planning files are preserved byte-for-byte. No application code, dependency, migration or deployment is changed.

Validate local document links, existing command/test references, unique F01–F25 and C01–C18 IDs, dependency consistency, mapping of every G01–G18/T01–T10, Markdown fences and whitespace. Report the actual checks in the task response. Product tests and the implementation cards remain unexecuted by this planning task.
