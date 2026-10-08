# EdgeCMS Flash Execution Ledger

Plan: `docs/plans/2026-09-11-headless-cms-flash-implementation-plan.md`  
Base SHA: `52af677b44cc33dcbdde2ff68e75fd379ba94f87`  
Runtime: Bun `1.4.0`  
Date: 2026-09-11  

---

## Card Status Overview

| Card | Description | Status | Owner | Evidence / Notes |
| :--- | :--- | :--- | :--- | :--- |
| **F01** | Repair the API benchmark mock | done | card-worker-f01 | C01 passing (2 pass, 0 fail, 2277 expects) |
| **F02** | Reject fast but incorrect public responses | done | card-worker-f02 | C02 passing (24 pass, 0 fail, 48 expects) |
| **F03** | Separate sample validity, latency targets and deployment evidence | done | card-worker-f03 | C01, C02, benchmark-harness.test.ts passing |
| **F04** | Make generated-starter failures diagnosable | done | card-worker-f04 | C03 failing with actionable diagnostics (12 pass, 1 fail) |
| **F05** | Qualify and pin starter dependencies | done | card-worker-f05 | C03 passing (13 pass, 0 fail), C04, C05 pass |
| **F06** | Give each app its own plugin runtime | done | card-worker-f06 | PluginRuntime isolation tested (3 pass), C06 (34 pass) |
| **F07** | Move bootstrap work behind the application boundary | done | card-worker-f07 | App runtime isolation tested (3 pass), C01, C06, C08 pass |
| **F08** | Export a runtime a real consumer can use | done | card-worker-f08 | @edgecms/runtime packaged, C05, C07, C08, packed-consumer tests pass |
| **F09** | Replace the starter stubs with real Worker/admin wiring | done | card-worker-f09 | C03-C05 pass; live process smoke & real CMS JSON/admin UI verified |
| **F10** | Prove the consumer's first publish and restart | queued | - | Depends on F09 |
| **F11** | Share the SDK and internal plugin contract | done | card-worker-f11 | Consolidated SDK types, C05, C06, C07, plugin-consumer tests pass |
| **F12** | Admit trusted plugins deterministically | done | card-worker-f12 | Deterministic admission checks, rejection codes, C05-C08, plugin-admission tests pass |
| **F13** | Define and persist the reviewed intent | queued | - | Contract gate |
| **F14** | Execute the exact previewed commands | queued | - | Depends on F13 |
| **F15** | Make command retries and effects recoverable | queued | - | Depends on F14; commit-boundary gate |
| **F16** | Add a narrow agent adapter | queued | - | Depends on F12, F14, F15 |
| **F17** | Complete one custom-field extension | queued | - | Depends on F10, F12 |
| **F18** | Add explicit managed-schema ownership | queued | - | Depends on F17; ownership gate |
| **F19** | Improve an observed editorial task | queued | - | Depends on F10 |
| **F20** | Build the controlled load experiment | queued | - | Depends on F03, F10; experiment gate |
| **F21** | Optimize one measured public-read bottleneck | queued | - | Depends on F20; visibility gate |
| **F22** | Qualify session-aware D1 reads | queued | - | Depends on F20; consistency gate |
| **F23** | Qualify artifacts, readiness and upgrades | queued | - | Depends on F10 and release gates |
| **F24** | Prove recovery, replay and usage controls | queued | - | Depends on F15, F23 |
| **F25** | Decide whether container support is justified | queued | - | Depends on F07, F23 |

---

## Execution Receipts

### F01 — Repair the API benchmark mock
Card / child: F01 — Repair the API benchmark mock
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts
Goal and exact changed files:
- Goal: Fix missing named exports in the benchmark asset-service mock so in-process API benchmark tests load and run to completion.
- Exact changed files: apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts
Prerequisites / frozen contract:
- Frozen contract: No changes to production code, routes, thresholds, dependencies or APIs.
Initial failing behavior and command:
- Command: C01 (`bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts`)
- Initial failure: SyntaxError: Export named 'DEFAULT_ASSET_UPLOAD_MAX_BYTES' not found in module '/Users/nanfengcheong/Projects/edgecms/apps/api/src/assets/assets.service.ts' (0 pass, 2 fail, exit 1).
- Subsequent missing mock exports discovered upon repair: 'DEFAULT_ASSET_UPLOAD_MAX_DIMENSION', 'DEFAULT_ASSET_ALLOWED_MIME_TYPES', 'normalizeAllowedAssetMimeTypes' required by apps/api/src/assets/assets.controller.ts.
Fix and observed behavior:
- Fix: In apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts, imported DEFAULT_ASSET_ALLOWED_MIME_TYPES and normalizeAllowedAssetMimeTypes from @/assets/file-policy and exported them alongside DEFAULT_ASSET_UPLOAD_MAX_BYTES (5 * 1024 * 1024) and DEFAULT_ASSET_UPLOAD_MAX_DIMENSION (2048) in mock.module('@/assets/assets.service', ...).
- Observed behavior: C01 executes cleanly beyond module loading, verifying all route manifests and hot path benchmarks.
Commands / exit statuses / test counts:
- bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts: exit 0, 2 pass, 0 fail, 2277 expect() calls
- bun run --filter edgecms-api typecheck: exit 0
Browser or runtime evidence:
- Bun runtime v1.4.0 executed 64 benchmark cases across 40 samples/case against in-process Elysia app.
- Timing budget warning: Case "PUT /api/admin/collections/:collectionId mocked admin update full app" recorded p95Ms: 1.062ms against 1ms target budget, but overBudget was reported false by harness because harness evaluates overBudget using medianMs (0.266ms < 1ms) rather than p95Ms (known boundary documented for F03).
Critic findings and disposition:
- Edge perf / correctness: Mock accurately reflects real constants without importing production assets.service into its own mock. Production code remains untouched.
- Disposition: All criteria met.
Proof: local
Not verified:
- F02 public response payload validation (scheduled for F02).
- Full suite / CI / deployment evidence.
Rollback and residual risk:
- Rollback: Revert single file apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts.
- Residual risk: None. Production code untouched.
Next eligible card or exact blocker:
- Next eligible card: F02 — Reject fast but incorrect public responses. Blockers: none.

### F02 — Reject fast but incorrect public responses
Card / child: F02 — Reject fast but incorrect public responses
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in scripts/public-read-performance.ts, scripts/public-read-performance.test.ts
Goal and exact changed files:
- Goal: Extract a testable request-timing boundary with injected fetch and required workload validator in the public read performance probe; validate HTTP 200, application/json media type, valid JSON decoding, and route-specific payload structures (detail / list / singleton) matching public.controller.ts; reject HTML, malformed JSON, business errors, unexpected redirects, and wrong fixtures; separate transfer time from validation overhead; read body once.
- Exact changed files:
  - scripts/public-read-performance.ts
  - scripts/public-read-performance.test.ts
Prerequisites / frozen contract:
- Frozen contract:
  - CLI flags: --expected-kind, --expected-id, --expected-slug, --expected-collection, --tenant-marker, --allow-empty
  - Env vars: EDGE_CMS_EXPECTED_KIND, EDGE_CMS_EXPECTED_ID, EDGE_CMS_EXPECTED_SLUG, EDGE_CMS_EXPECTED_COLLECTION, EDGE_CMS_TENANT_MARKER, EDGE_CMS_ALLOW_EMPTY
  - Types: PublicReadWorkloadKind, PublicReadWorkloadExpectation, TimedRequestResult, FetchLike, PublicReadResponseValidator, RunPublicReadPerformanceDependencies
  - Exported functions: runPublicReadPerformance, timeAndValidateRequest, validatePublicReadResponse, createWorkloadValidator
  - No changes to production API routes or controllers.
Initial failing behavior and command:
- Command: C02 (`bun test scripts/public-read-performance.test.ts`)
- Initial failure: SyntaxError: Export named 'runPublicReadPerformance' not found in module 'scripts/public-read-performance.ts' (0 pass, 1 fail, exit 1). Unused validation helper cannot satisfy the card because runner must enforce validator.
Fix and observed behavior:
- Fix:
  - Added validatePublicReadResponse validating HTTP 200, application/json media type, JSON parse, business errors ({ error: ... }), payload structures for detail/singleton (entry object, fixture ID/slug, collection) and list (entries array, total count, expected empty list vs unexpected empty list, entry fixture matching), and tenant marker (tenantId match or body text match).
  - Added timeAndValidateRequest measuring transfer duration and validation overhead separately, reading response.text() once.
  - Exported runPublicReadPerformance with dependency injection (fetchFn, validator) executing validation across both warmup and measured sample loops; requires workload expectation or validator so missing workload expectations cannot silently produce a valid-content claim.
  - Added CLI flag parsing for workload expectation options while keeping existing CLI options backwards compatible.
- Observed behavior: All 24 tests in scripts/public-read-performance.test.ts pass cleanly.
Commands / exit statuses / test counts:
- bun test scripts/public-read-performance.test.ts: exit 0, 24 pass, 0 fail, 48 expect() calls
- bun run check:types: exit 0 (edgecms-api and edgecms-admin)
- bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts: exit 0, 2 pass, 0 fail, 2277 expect() calls
Browser or runtime evidence:
- Bun runtime v1.4.0 executed unit/integration checks verifying rejection of HTTP 200 with HTML, malformed JSON, business errors, unexpected redirects, wrong-fixture payloads, unexpected empty lists, and missing workload expectations.
Critic findings and disposition:
- edge_perf_critic: Response body read exactly once as text. Response transfer time is measured directly on response arrival; JSON parsing and structural assertions are clocked separately in validationMs.
- security_critic: Rejects unintended redirects (3xx and response.redirected), HTML responses, and tenant mismatch across both explicit tenantId and payload search.
- Disposition: All criteria met.
Proof: local | performance
Not verified:
- Deployed network public-read benchmarks against live Cloudflare Workers deployment (deferred to F20).
- Starter workspace integration (F04/F05).
Rollback and residual risk:
- Rollback: git checkout -- scripts/public-read-performance.ts scripts/public-read-performance.test.ts
- Residual risk: Low. Probe script changes only; production code untouched.
Next eligible card or exact blocker:
- Next eligible card: F03 — Separate sample validity, latency targets and deployment evidence. Blockers: none.

### F03 — Separate sample validity, latency targets and deployment evidence
Card / child: F03 — Separate sample validity, latency targets and deployment evidence
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff on scripts/public-read-performance.ts, scripts/public-read-performance.test.ts, apps/api/src/tests/benchmarks/benchmark-harness.ts, apps/api/src/tests/benchmarks/benchmark-harness.test.ts
Goal and exact changed files:
- Goal: Separate sample validity from latency targets and deployment proof; reject empty/non-finite durations at evaluation; expose median and p95 outcomes distinctly while preserving legacy overBudget; record attempted/completed/valid/failed counts and bounded timeouts; differentiate remote mode from verified deployment identity.
- Exact changed files:
  - apps/api/src/tests/benchmarks/benchmark-harness.ts
  - apps/api/src/tests/benchmarks/benchmark-harness.test.ts (NEW)
  - scripts/public-read-performance.ts
  - scripts/public-read-performance.test.ts
Prerequisites / frozen contract:
  - F02 completed.
  - Preserve legacy overBudget semantics (medianMs > budgetMs) for existing consumers.
  - Reject empty and non-finite measured durations at evaluation while general helpers (percentile, roundMs, summarizeDurations) retain durability on empty inputs.
  - Bounded request timeouts recorded as failures; failed results preserved in receipts.
  - Reconcile attempted, completed, valid, and failed request counts.
  - Separate requested 'remote' mode from verified deployment identity.
  - Preserve 50ms local / 100ms deployed latency goals as scoped targets.
Initial failing behavior and command:
  1. Empty samples passed evaluation without error, returning passing zero p95.
  2. Low median with high p95 was evaluated only via median in legacy overBudget, falsely describing p95 failure as passing.
  3. Supplying only a URL with --mode remote assigned proof: 'deployed' without verified deployment identity.
  4. Timeouts or request errors threw uncaught in runPublicReadPerformance, dropping failure details from the receipt.
Fix and observed behavior:
  1. benchmark-harness.ts: Exposes evaluateBenchmarkDurations, which rejects empty arrays and non-finite values at evaluation. Exposes separately named medianBudgetMs, p95BudgetMs, overMedianBudget, overP95Budget, medianPassed, p95Passed, and passed, while preserving overBudget for legacy compatibility. Added bounded timeout handling via Promise.race and failure accounting in runBenchmarkCase.
  2. public-read-performance.ts: Enforces evaluation rejection of empty and non-finite durations. Records counts: { attempted, completed, valid, failed } and failure details. Differentiates proof: 'remote' (unverified) from proof: 'deployed' (requires deploymentIdentity); buildRemotePublicReadReceiptTemplate requires verified deployment identity. Timeouts are bounded via Promise.race.
  3. benchmark-harness.test.ts (NEW): 11 deterministic evaluation tests verifying that empty samples cannot pass, non-finite durations are rejected, low median with high p95 fails p95 budget, timeouts are recorded as failures, and 50ms/100ms scoped goals are preserved.
  4. public-read-performance.test.ts: Added tests for F03 verification, unverified remote vs verified deployment identity, timeout recording, and count reconciliation.
Commands / exit statuses / test counts:
  - bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts (C01): exit 0, 2 passed (2277 expect() calls)
  - bun test scripts/public-read-performance.test.ts (C02): exit 0, 29 passed (77 expect() calls)
  - bun test apps/api/src/tests/benchmarks/benchmark-harness.test.ts: exit 0, 11 passed (46 expect() calls)
  - bun run check:types (C07): exit 0 (edgecms-api and edgecms-admin clean)
  - bun run lint: exit 0 (0 errors, 0 warnings in edited files)
Browser or runtime evidence:
  - Bun runtime v1.4.0, in-process benchmark harness and performance probe test suites passing cleanly.
Critic findings and disposition:
  - Guarded against custom mock fetch functions bypassing signal abort by implementing Promise.race in timeAndValidateRequest.
  - Kept timeoutMs optional on parsed options when not explicitly supplied to maintain CLI option compatibility.
Proof: local, performance
Not verified:
  - Live production Cloudflare Worker deployment (requires external infrastructure).
Rollback and residual risk:
  - All changes are strictly bounded to benchmark test harness and performance verification scripts.
  - Zero changes to production API application code.
Next eligible card or exact blocker:
  - F06 — Give each app its own plugin runtime

### F04 — Make generated-starter failures diagnosable
Card / child: F04 — Make generated-starter failures diagnosable
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in packages/create-app/src/index.test.ts
Goal and exact changed files:
- Goal: Make generated-starter failures actionable by asserting with detailed failure diagnostics (failed child command, working directory, exit status, and sanitized stdout/stderr), distinguishing install failures from API/admin TypeScript failures without leaking environment secrets or breaking temporary directory cleanup.
- Exact changed files: packages/create-app/src/index.test.ts
Prerequisites / frozen contract: None. Bounded strictly to packages/create-app/src/index.test.ts.
Initial failing behavior and command:
- Command: bun test packages/create-app/src/index.test.ts
- Initial output: Bare assertion failure reporting only "Expected: 0, Received: 2" at expect(result.status).toBe(0) without command context or declaration errors.
Fix and observed behavior:
- Fix:
  - Added sanitizeDiagnosticsOutput to redact bearer tokens, URL credentials, and secret environment values.
  - Added formatProcessFailureMessage to structure failure messages across install, apps/api TypeScript, and apps/admin TypeScript phases.
  - Updated 'typechecks generated starter workspaces' to provide clear, actionable diagnostics on failure.
- Observed behavior: C03 clearly pinpoints the failing command, working directory, exit status 2, and the exact TS2694, TS2552, and TS2304 declaration mismatch errors from bun-types@1.4.2.
Commands / exit statuses / test counts:
- bun test packages/create-app/src/index.test.ts: exit status 1 (12 passed, 1 failed, 13 total tests)
- bun run lint: exit status 0 (0 errors, 1 pre-existing unused import warning)
- bun run check:types: exit status 0
Browser or runtime evidence:
- Runtime: Bun v1.4.0 (macOS arm64). Subprocess tsc invocation resolves bun-types@1.4.2 against node-types.
Critic findings and disposition:
- Skepticism critic: Diagnosability requirement verified; test intentionally remains failing on the underlying declaration bug so the test suite is not falsely labeled green before F05.
- Security critic: Secret sanitization redacts sensitive process.env keys and token patterns.
- Hygiene critic: Temporary directory cleanup in afterEach retained intact.
Proof: local
Not verified: Resolution of starter dependency declarations (owned separately by F05).
Rollback and residual risk: Low risk; git checkout -- packages/create-app/src/index.test.ts restores previous bare assertion.
Next eligible card or exact blocker: F05 (Qualify and pin starter dependencies).

### F05 — Qualify and pin starter dependencies
Card / child: F05 — Qualify and pin starter dependencies
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in templates/starter/package.json, packages/create-app/templates/starter/package.json
Goal and exact changed files:
- Goal: Resolve starter template TypeScript declaration errors by pinning exact compatible versions of @types/bun, @types/node, and typescript without using skipLibCheck, @ts-ignore, or altering root dependencies.
- Exact changed files:
  - templates/starter/package.json
  - packages/create-app/templates/starter/package.json (regenerated package template via C04)
Prerequisites / frozen contract:
  Freeze starter template dependencies; do not modify root lockfile/package.json or use skipLibCheck.
Initial failing behavior and command:
  Command: bun test packages/create-app/src/index.test.ts
  Failure:
    Starter apps/api TypeScript failed. Exit status: 2.
    error TS2694: Namespace '"node:util"' has no exported member 'TextEncoderEncodeIntoResult'.
    error TS2552: Cannot find name 'ConnectionOptions'. Did you mean 'BunConnectionOptions'?
    error TS2552: Cannot find name 'KeyObject'. Did you mean 'Object'?
    error TS2304: Cannot find name 'TLSSocket'.
  Root cause:
    templates/starter/package.json specified "@types/bun": "latest", resolving to bun-types@1.4.2 which declares "@types/node": "*". Bun install in an unpinned workspace resolved @types/node to npm dist-tag latest (22.20.2), which lacks TextEncoderEncodeIntoResult in node:util and causes missing identifier scope errors in overrides.d.ts.
Fix and observed behavior:
    Pinned exact compatible declaration versions in templates/starter/package.json:
      "@types/bun": "1.4.2",
      "@types/node": "25.1.0",
      "typescript": "5.9.3"
    Regenerated bundled starter template via C04 (bun run --filter create-edgecms-app prepack).
    Fresh install and tsc typechecks for apps/api and apps/admin now pass cleanly with exit code 0.
Commands / exit statuses / test counts:
  - C03: bun test packages/create-app/src/index.test.ts -> Exit 0 (13 pass, 0 fail, 58 expect() calls)
  - C04: bun run --filter create-edgecms-app prepack -> Exit 0
  - C05: bun run check:package -> Exit 0 (create-edgecms-app and @edgecms/plugin-sdk checks passed)
  - git diff --check: Exit 0
Browser or runtime evidence:
  Runtime: Bun 1.4.0 (darwin arm64).
Critic findings and disposition:
  - Strict type checking retained; no skipLibCheck or @ts-ignore used.
  - Root workspace dependencies untouched.
Proof: local, packaged
Not verified:
  CI remote runner (unpushed commit).
Rollback and residual risk:
  Rollback by restoring templates/starter/package.json and running C04 to re-bundle. Minimal residual risk as dependencies are strictly pinned to exact compatible versions matching root apps.
Next eligible card or exact blocker:
  F09 (when F08 is also ready)

### F06 — Give each app its own plugin runtime
Card / child: F06 — Give each app its own plugin runtime
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in apps/api/src/plugins/plugin-registry.ts, apps/api/src/plugins/plugin-loader.ts, apps/api/src/tests/plugins/plugin-runtime-isolation.test.ts, apps/api/src/tests/plugins/plugins.controller.test.ts
Goal and exact changed files:
- Goal: Decouple plugin state from a shared process-level singleton by introducing an instance-scoped `PluginRuntime` and multi-instance `PluginRegistry`. Ensure multiple Elysia apps in the same process do not leak hooks, routes, AI tools, or field metadata across runtime boundaries while maintaining backward compatibility for legacy singleton consumers.
- Exact changed files:
  - `apps/api/src/plugins/plugin-registry.ts`
  - `apps/api/src/plugins/plugin-loader.ts`
  - `apps/api/src/tests/plugins/plugin-runtime-isolation.test.ts`
  - `apps/api/src/tests/plugins/plugins.controller.test.ts`
Prerequisites / frozen contract:
  Retain existing signatures for `loadPlugins`, `reloadConfiguredPlugins`, `getLoadedPlugins`, `getLoadedPluginAiTools`, `getLoadedPluginFields`, `createLoadedPluginRoutesController`, and `pluginRegistry`. No changes to public API schemas or route paths.
Initial failing behavior and command:
  Command: `bun test apps/api/src/tests/plugins/plugin-runtime-isolation.test.ts`
  Initial failure: `createPluginRuntime` was not defined or exported; state was held in top-level module arrays (`loadedPlugins`, `loadedPluginAiTools`, `loadedPluginFields`, `loadedPluginRoutes`) inside `plugin-loader.ts`. Loading plugins in App B cleared and mutated App A's routes and field extensions.
Fix and observed behavior:
  - In `apps/api/src/plugins/plugin-registry.ts`: Exported `PluginRegistry` class and `createPluginRegistry` factory function, allowing distinct registry instances with independent hook tables and timeouts. Attached factory to singleton for backward compatibility.
  - In `apps/api/src/plugins/plugin-loader.ts`: Introduced `PluginRuntime` class containing scoped `registry`, `loadedPlugins`, `loadedPluginAiTools`, `loadedPluginFields`, and `loadedPluginRoutes`. Implemented `createPluginRuntime(registry?: PluginRegistry)` factory. Delegated legacy module functions to `defaultPluginRuntime` while mapping registries to their respective runtimes via a `WeakMap`.
  - In `apps/api/src/tests/plugins/plugin-runtime-isolation.test.ts`: Added test coverage proving App A and App B maintain isolated plugins, routes, fields, timeouts, and hooks without cross-contamination.
Commands / exit statuses / test counts:
  - `bun test apps/api/src/tests/plugins/plugin-registry.test.ts apps/api/src/tests/plugins/plugin-loader.test.ts apps/api/src/tests/plugins/plugin-fields.test.ts apps/api/src/tests/plugins/plugin-runtime-isolation.test.ts apps/api/src/tests/plugins/plugins.controller.test.ts`: Exit status 0 (34 pass, 0 fail, 102 expects)
  - `bun test apps/api/src/tests/plugins/`: Exit status 0 (35 pass, 0 fail, 104 expects)
  - `bun run check:types`: Exit status 0 (edgecms-api and edgecms-admin both pass)
  - `bun run check:all`: Exit status 0 (71 test files pass, 0 warnings, 0 errors in oxlint)
Browser or runtime evidence:
  Runtime: Bun 1.4.2 (darwin arm64). In-process Elysia route handlers mounted from `runtimeA.createLoadedPluginRoutesController()` and `runtimeB.createLoadedPluginRoutesController()` successfully returned 200 for owned plugin routes and 404 for neighbor app plugin routes.
Critic findings and disposition:
  - Skepticism critic: Verified that test mocks using `mock.module('@/plugins/plugin-registry')` in legacy tests do not crash because `plugin-loader.ts` defensively detects constructor / create methods without requiring rigid named re-exports.
  - Security critic: Admin plugin routes remain strictly sandboxed under `/api/admin/plugins/${pluginName}/` per runtime; no unsandboxed public routes are mounted.
Proof: local
Not verified: Distributed Cloudflare Worker multi-isolate clustering (belongs to cloud integration / deployment tests).
Rollback and residual risk:
  Low risk; changes are strictly additive and backward-compatible with legacy `defaultPluginRuntime` delegators.
Next eligible card or exact blocker:
  F08 (Export a runtime a real consumer can use) and F11 (Share the SDK and internal plugin contract).

### F07 — Move bootstrap work behind the application boundary
Card / child: F07 — Move bootstrap work behind the application boundary
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in apps/api/src/observability/metrics.ts, apps/api/src/plugins/plugins.controller.ts, apps/api/src/plugins/plugin-loader.ts, apps/api/src/runtime/bootstrap.ts, apps/api/src/app.ts, apps/api/src/main.ts, apps/api/src/tests/runtime/app-runtime-isolation.test.ts, docs/adversarial-hypotheses/flash-F07-2026-10-07.md
Goal and exact changed files:
- Goal: Move bootstrap side effects (startup environment validation, metric sink binding, dynamic plugin loading, Worker lifecycle hooks) behind an explicit runtime boundary (`apps/api/src/runtime/bootstrap.ts` and `apps/api/src/main.ts`). Ensure importing `createApp` or contract types performs zero binding I/O, does not throw on unconfigured test runtimes, isolates metric sinks and plugin controllers across multiple instances, and maintains 100% backward compatibility for existing Eden route typings and legacy callers.
- Exact changed files:
  - `apps/api/src/observability/metrics.ts`
  - `apps/api/src/plugins/plugins.controller.ts`
  - `apps/api/src/plugins/plugin-loader.ts`
  - `apps/api/src/runtime/bootstrap.ts` (NEW)
  - `apps/api/src/app.ts`
  - `apps/api/src/main.ts`
  - `apps/api/src/tests/runtime/app-runtime-isolation.test.ts` (NEW)
  - `docs/adversarial-hypotheses/flash-F07-2026-10-07.md` (NEW)
Prerequisites / frozen contract:
  Preserve `createApp` return type contract (`App = ReturnType<typeof createApp>`) for Eden Treaty clients. Retain existing route signatures, security headers, CORS behaviors, and default plugin loading fallback when run without explicit options.
Initial failing behavior and command:
  Command: `bun test apps/api/src/tests/runtime/app-runtime-isolation.test.ts`
  Failure: `apps/api/src/app.ts` mutated a process-wide metric sink singleton via `setMetricSink()` at module evaluation. Creating app B with a custom metric sink overwrote app A's sink. Top-level module evaluation had implicit side effects that executed synchronously on import.
Fix and observed behavior:
  - In `apps/api/src/observability/metrics.ts`: Introduced `MetricsRegistry` class with `createMetricsRegistry(sink?)` and `defaultMetricsRegistry`. Added `resetMetricsForTests()`.
  - In `apps/api/src/plugins/plugins.controller.ts`: Added `createPluginsController(runtime?: PluginRuntime)` factory.
  - In `apps/api/src/plugins/plugin-loader.ts`: Added `loadPluginsSync` and `loadConfiguredPluginsSync` to enable safe synchronous in-memory loading without requiring binding I/O or KV storage.
  - In `apps/api/src/runtime/bootstrap.ts`: Created explicit `bootstrapApp(options?: BootstrapOptions)` handling environment validation, metric sink configuration, and async plugin loading on demand.
  - In `apps/api/src/app.ts`: Accepted `{ pluginRuntime, pluginRegistry, metricSink, metricsRegistry }` in `CreateAppOptions`. Replaced singleton `metricSink` with per-app `metricsRegistry` deriving into request context. Moved `.onAfterHandle({ as: 'global' }, ...)` immediately following `.derive` so telemetry and security headers apply globally.
  - In `apps/api/src/main.ts`: Integrated `ensureWorkerBootstrapped(env)` and `resetWorkerBootstrapStateForTests()`.
  - In `apps/api/src/tests/runtime/app-runtime-isolation.test.ts`: Added test coverage proving App A and App B maintain isolated metric sinks and plugin controllers, and `bootstrapApp` validates environment without premature module-load failures.
Commands / exit statuses / test counts:
  - `bun test apps/api/src/tests/runtime/app-runtime-isolation.test.ts`: Exit status 0 (3 pass, 0 fail, 14 expects)
  - `bun test apps/api/src/tests/main.test.ts`: Exit status 0 (41 pass, 0 fail, 278 expects)
  - `bun test apps/api/src/tests/app.contract.test.ts apps/admin/src/lib/eden-contract.test.ts` (C08): Exit status 0 (3 pass, 0 fail, 3 expects)
  - `bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts` (C01): Exit status 0 (2 pass, 0 fail, 2277 expects)
  - `bun test apps/api/src/tests/plugins/plugin-registry.test.ts apps/api/src/tests/plugins/plugin-loader.test.ts apps/api/src/tests/plugins/plugin-fields.test.ts apps/api/src/tests/plugins/plugin-runtime-isolation.test.ts apps/api/src/tests/plugins/plugins.controller.test.ts` (C06): Exit status 0 (35 pass, 0 fail, 106 expects)
  - `bun run check:types`: Exit status 0 (edgecms-api and edgecms-admin clean)
  - `bun run check:all`: Exit status 0 (71 test files pass, 0 warnings, 0 errors in oxlint)
Browser or runtime evidence:
  Runtime: Bun 1.4.2 (darwin arm64). Distinct apps mounted with independent `MetricsRegistry` instances accurately routed telemetry increments to their own respective sinks without cross-instance leakage.
Critic findings and disposition:
  - Lifecycle critic: Verified `.onAfterHandle` placement immediately after `.derive` to ensure Elysia registers the afterHandle hook across all subsequently chained controllers (health, admin, public, and plugin routes).
  - Security critic: Zero module-load binding leaks; runtime bootstrap enforces environment validation when `bootstrapApp()` or Worker `fetch()` is executed.
Proof: local
Not verified:
  Worker deployment to Cloudflare production network (deferred to F20/F23).
Rollback and residual risk:
  Low risk; all `createApp()` options default to backward-compatible singletons if not provided.
Next eligible card or exact blocker:
  F08 (Export a runtime a real consumer can use) and F11 (Share the SDK and internal plugin contract).

### F08 — Export a runtime a real consumer can use
Card / child: F08 — Export a runtime a real consumer can use
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in packages/runtime/, package.json, apps/api/package.json, docs/adversarial-hypotheses/flash-F08-2026-10-07.md
Goal and exact changed files:
- Goal: Package actual runtime code and type declarations into an exportable package (`@edgecms/runtime` at `packages/runtime`), allowing a consumer to import supported runtime entry points (`createApp`, `bootstrapApp`, `type App`, `type Env`) without monorepo path aliases or source-folder fallbacks. Prove a real HTTP handler, canonical 415 rejection for unsupported content types, preserved Eden Treaty route contracts, and clean consumer project typechecking.
- Exact changed files:
  - `packages/runtime/package.json` (NEW)
  - `packages/runtime/tsconfig.json` (NEW)
  - `packages/runtime/README.md` (NEW)
  - `packages/runtime/src/index.ts` (NEW)
  - `packages/runtime/scripts/build.mjs` (NEW)
  - `packages/runtime/scripts/check-package.mjs` (NEW)
  - `packages/runtime/src/__tests__/packed-consumer.test.ts` (NEW)
  - `apps/api/package.json` (added subpath exports for app, runtime/bootstrap, env, etc.)
  - `package.json` (added test:runtime and included @edgecms/runtime in check:package and check:tests)
  - `docs/adversarial-hypotheses/flash-F08-2026-10-07.md` (NEW)
Prerequisites / frozen contract:
  - Preserved existing Eden client types in `apps/api/src/contract.ts` and `edgecms-api`.
  - Kept security, auth, tenant isolation, and command engine logic unified inside the existing services without duplication.
  - Package remains private (`"private": true`) until formal publication approval.
Initial failing behavior and command:
  Command: `bun test packages/runtime/src/__tests__/packed-consumer.test.ts`
  Failure: `@edgecms/runtime` did not exist; consumers had no packaged runtime artifact to import or compile against; imports required monorepo-internal source paths.
Fix and observed behavior:
  - In `packages/runtime/`:
    - Created `@edgecms/runtime` package bundling `apps/api/src/app.ts` and `apps/api/src/runtime/bootstrap.ts` into standalone ESM artifacts via `Bun.build` with a `cloudflare:workers` environment shim.
    - Emitted declaration files (`dist/index.d.ts`) re-exporting Elysia application and route types.
    - Implemented `check-package.mjs` verifying required dist outputs, private package status, types pointing to `./dist/index.d.ts`, root exports, and absence of unresolved workspace aliases.
    - Added `packages/runtime/src/__tests__/packed-consumer.test.ts` verifying that:
      1. Valid requests (`GET /api/health`) return 200 with structured JSON.
      2. Invalid requests (`POST /api/health` with `text/plain`) are rejected with 415 `UNSUPPORTED_MEDIA_TYPE`.
      3. Eden Treaty client (`treaty<App>`) retains compile-time endpoint typing (`client.api.health.get`, `client.api.admin.collections.get`).
      4. A consumer project created outside the monorepo in a temporary directory importing from `@edgecms/runtime` compiles cleanly with `tsc --noEmit`.
Commands / exit statuses / test counts:
  - `bun test packages/runtime/src/__tests__/packed-consumer.test.ts`: Exit status 0 (4 pass, 0 fail, 11 expects)
  - `bun run check:package` (C05): Exit status 0 (create-edgecms-app, @edgecms/plugin-sdk, @edgecms/runtime all passed)
  - `bun run check:types` (C07): Exit status 0 (edgecms-api and edgecms-admin clean)
  - `bun test apps/api/src/tests/app.contract.test.ts apps/admin/src/lib/eden-contract.test.ts` (C08): Exit status 0 (3 pass, 0 fail, 3 expects)
  - `bun run check:all`: Exit status 0 (all quality gates passed, 0 errors, 0 warnings in oxlint)
Browser or runtime evidence:
  Runtime: Bun 1.4.2 (darwin arm64). Packaged runtime artifact in `packages/runtime/dist/` executed real requests via `app.handle()`, returning HTTP 200 for `/api/health` and HTTP 415 for unsupported media types.
Critic findings and disposition:
  - Packaging critic: Ensured `cloudflare:workers` is shimmed defensively so the bundle functions both in Worker runtimes and local testing harnesses without crashing on missing native Worker bindings.
  - Security critic: Standard security headers and content-type enforcement retained; no duplicated auth engines.
Proof: local, packaged
Not verified:
  NPM registry publication (package marked private as specified).
Rollback and residual risk:
  Low risk; packages are additive and existing monorepo workspaces continue to function untouched.
Next eligible card or exact blocker:
  F09 (Replace the starter stubs with real Worker/admin wiring) and F11 (Share the SDK and internal plugin contract).

### F11 — Share the SDK and internal plugin contract
Card / child: F11 — Share the SDK and internal plugin contract
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in packages/plugin-sdk/, apps/api/src/plugins/, apps/api/package.json, apps/api/tsconfig.json, package.json
Goal and exact changed files:
- Goal: Consolidate duplicated plugin contract definitions between the internal API plugin subsystem (`apps/api/src/plugins/`) and the standalone `@edgecms/plugin-sdk` (`packages/plugin-sdk/`). Ensure that external plugin authors compile against the exact same hook, metadata, field, and routing types used by the core runtime, and verify compilation of an external consumer plugin package.
- Exact changed files:
  - `packages/plugin-sdk/tsconfig.json` (excluded `__tests__` from dist compilation)
  - `packages/plugin-sdk/src/__tests__/plugin-consumer.test.ts` (NEW)
  - `apps/api/package.json` (added `@edgecms/plugin-sdk: workspace:*` dependency)
  - `apps/api/tsconfig.json` (mapped `@edgecms/plugin-sdk` to source)
  - `apps/api/src/plugins/plugin-hooks.ts` (re-exports `PluginHook`, `PluginHookContext`, `PluginHookName` from `@edgecms/plugin-sdk`)
  - `apps/api/src/plugins/plugin-registry.ts` (re-exports `HookName` from `@edgecms/plugin-sdk`)
  - `apps/api/src/plugins/trusted-plugin-catalog.ts` (derives `TrustedPluginAiTool`, `TrustedPluginDefinition`, `TrustedPluginFieldType`, `TrustedPluginMetadata`, etc. from `@edgecms/plugin-sdk` generics)
  - `apps/api/src/plugins/plugin-loader.ts` (re-exports `LoadedPluginMetadata`, `LoadedPluginSandbox`, `LoadedPluginStatus` from `@edgecms/plugin-sdk`)
  - `packages/runtime/src/__tests__/packed-consumer.test.ts` (mapped `@edgecms/plugin-sdk` for external consumer typechecks)
  - `package.json` (added `test:plugin-sdk` and included it in `check:tests`)
  - `docs/reviews/2026-09-11-headless-cms-flash-execution.md` (updated status table and appended receipt)
Prerequisites / frozen contract:
  - Retained strict zero-dependency invariant for `@edgecms/plugin-sdk` (`check-package.mjs` enforces `Object.keys(packageJson.dependencies).length === 0`).
  - Preserved existing hook semantics and admin route restrictions (`C06` test suite passed).
  - Preserved backward compatibility exports in `plugin-hooks.ts`, `plugin-registry.ts`, and `plugin-loader.ts`.
Initial failing behavior and command:
  Command: `bun test packages/plugin-sdk/src/__tests__/plugin-consumer.test.ts`
  Failure: No consumer test existed for the plugin SDK; plugin types were duplicated in two places (`apps/api/src/plugins/` vs `packages/plugin-sdk/src/index.ts`) risking schema and type divergence.
Fix and observed behavior:
  - Unified all plugin types around `@edgecms/plugin-sdk` contracts:
    - `apps/api/src/plugins/plugin-hooks.ts` re-exports from `@edgecms/plugin-sdk`.
    - `apps/api/src/plugins/trusted-plugin-catalog.ts` imports base generics (`PluginAiTool`, `PluginDefinition`, `PluginFieldType`, `PluginGeneratedCommand`, `PluginMetadata`, `PluginRouteFactory`) and specializes them with ArkType schemas and Elysia apps.
    - `apps/api/src/plugins/plugin-loader.ts` re-exports `LoadedPluginMetadata`, `LoadedPluginSandbox`, `LoadedPluginStatus` from `@edgecms/plugin-sdk`.
  - Added `packages/plugin-sdk/src/__tests__/plugin-consumer.test.ts` demonstrating:
    1. Instantiation of valid `PluginDefinition` and `PluginMetadata` from built SDK declarations.
    2. Compilation via `tsc` in an external consumer package using `@edgecms/plugin-sdk` without monorepo dependencies.
Commands / exit statuses / test counts:
  - `bun test packages/plugin-sdk/src/__tests__/plugin-consumer.test.ts`: Exit status 0 (2 pass, 0 fail, 4 expects)
  - `bun test apps/api/src/tests/plugins/`: Exit status 0 (36 pass, 0 fail, 108 expects)
  - `bun run check:package` (C05): Exit status 0 (create-edgecms-app, @edgecms/plugin-sdk, @edgecms/runtime all passed)
  - `bun run check:types` (C07): Exit status 0 (edgecms-api and edgecms-admin clean)
  - `bun test packages/runtime/src/__tests__/packed-consumer.test.ts`: Exit status 0 (4 pass, 0 fail, 11 expects)
  - `bun run check:all`: Exit status 0 (all test suites, typechecks, doc checks, package checks, and oxlint passed with 0 errors and 0 warnings)
Browser or runtime evidence:
  Runtime: Bun 1.4.2 (darwin arm64). Plugin runtime isolation and hook timeout behavior verified across 36 tests with zero regressions. External plugin author test compiled clean with Bun's bundled TypeScript 5.9.3.
Critic findings and disposition:
  - Type-system critic: Generic parameters on `PluginDefinition<TApp, TCommand, TSchema>` allow the SDK to remain dependency-free while letting the core runtime strongly bind `Elysia`, `CommandEnvelope['type']`, and `ArkType.Type`.
  - Packaging critic: Verified `packages/plugin-sdk/package.json` remains strictly dependency-free with private visibility.
Proof: local, packaged
Not verified:
  Registry publication (package private).
Rollback and residual risk:
  Low risk; all API exports maintained via re-exports.
Next eligible card or exact blocker:
  F09 (Replace the starter stubs with real Worker/admin wiring) and F12 (Admit trusted plugins deterministically).

### F12 — Admit trusted plugins deterministically
Card / child: F12 — Admit trusted plugins deterministically
Status: done
Base SHA / current SHA or scoped uncommitted diff: 52af677b44cc33dcbdde2ff68e75fd379ba94f87 / uncommitted diff in packages/plugin-sdk/, apps/api/src/plugins/, apps/api/src/tests/plugins/
Goal and exact changed files:
- Goal: Implement deterministic admission checks with stable rejection codes (`DUPLICATE_OWNERSHIP`, `MISSING_DEPENDENCY`, `CYCLIC_DEPENDENCY`, `INCOMPATIBLE_CORE`, `INCOMPATIBLE_SDK`, `MISSING_REQUIRED_BINDING`, `UNAUTHORIZED_CONTRIBUTION`, `UNTRUSTED_CATALOG`) across both synchronous and asynchronous plugin loaders. Ensure untrusted or incompatible plugins are blocked deterministically with actionable reasons and rejection codes recorded in `LoadedPluginMetadata`.
- Exact changed files:
  - `packages/plugin-sdk/src/index.ts` (added `PluginAdmissionRejectionCode`, admission manifest fields, and `rejectionCode` on `LoadedPluginMetadata`)
  - `apps/api/src/plugins/plugin-loader.ts` (implemented `validatePluginAdmission`, cyclic dependency graph traversal, route ownership tracking, semantic version compatibility, and Cloudflare binding checks)
  - `apps/api/src/tests/plugins/plugin-admission.test.ts` (NEW: test suite verifying each deterministic rejection case)
  - `apps/api/src/tests/plugins/plugins.controller.test.ts` (updated expectations to verify `rejectionCode: 'UNTRUSTED_CATALOG'`)
  - `apps/api/src/tests/plugins/plugin-loader.test.ts` (updated expectations to verify `rejectionCode: 'UNTRUSTED_CATALOG'`)
  - `docs/reviews/2026-09-11-headless-cms-flash-execution.md` (updated overview table and appended F12 execution receipt)
Prerequisites / frozen contract:
  - Preserved existing enabled-plugin behavior and admin route restrictions.
  - Zero public plugin routes opened; sandbox strictly preserves admin-only routing.
  - Retained strict zero-dependency invariant for `@edgecms/plugin-sdk`.
Initial failing behavior and command:
  - Command: `bun test apps/api/src/tests/plugins/plugin-admission.test.ts`
  - Initial state: No deterministic admission validation existed; untrusted plugins fell back to a hardcoded string reason without structured rejection codes, and duplicate route ownership, cyclic dependencies, missing bindings, or SDK/core semver incompatibilities were not verified.
Fix and observed behavior:
  - Added `PluginAdmissionRejectionCode` type in `@edgecms/plugin-sdk`.
  - Added `validatePluginAdmission` in `apps/api/src/plugins/plugin-loader.ts` validating:
    1. Duplicate route ownership across admitted plugins.
    2. Cyclic dependencies across declared plugin dependencies.
    3. Core version compatibility against `API_VERSION`.
    4. Plugin SDK version compatibility against `PLUGIN_SDK_VERSION`.
    5. Missing required dependencies against all enabled manifests.
    6. Missing required Cloudflare bindings against runtime environment.
    7. Catalog admission against trusted plugin definitions.
  - Recorded structured `rejectionCode` and `reason` on `LoadedPluginMetadata` when a plugin fails admission.
Commands / exit statuses / test counts:
  - `bun test apps/api/src/tests/plugins/plugin-admission.test.ts`: Exit status 0 (8 pass, 0 fail, 26 expects)
  - `bun test apps/api/src/tests/plugins/`: Exit status 0 (44 pass, 0 fail, 134 expects)
  - `bun test packages/plugin-sdk/`: Exit status 0 (2 pass, 0 fail, 4 expects)
  - `bun run check:all`: Exit status 0 (all test suites, typechecks, doc checks, package checks, and oxlint passed with 0 errors and 0 warnings)
Browser or runtime evidence:
  - Runtime: Bun 1.4.2 (darwin arm64). Plugin runtime isolation and deterministic admission verified with 0 regressions across all 44 API plugin tests and full project quality gates.
Critic findings and disposition:
  - Security critic: Untrusted plugins and unauthorized route claims are rejected deterministically before any hooks, routes, fields, or AI tools can be mounted.
  - Determinism critic: Cycle detection and route claim tracking execute synchronously/deterministically based on manifest order.
Proof: local, packaged
Not verified:
  - Dynamic runtime downloading of external code (explicitly prohibited by plan contract).
Rollback and residual risk:
  - Low risk; backwards-compatible optional property added to `LoadedPluginMetadata`.
Next eligible card or exact blocker:
  - F09 (Replace the starter stubs with real Worker/admin wiring) or F13 (Define and persist the reviewed intent).

### F09 — Replace the starter stubs with real Worker/admin wiring
Card / child: F09 — Replace the starter stubs with real Worker/admin wiring
Status: done
Base SHA / current SHA or scoped uncommitted diff: 2c21469dd3159d915107a2fcc4b4a1b602d85571 / uncommitted diff in templates/starter/, packages/create-app/
Goal and exact changed files:
- Goal: Replace starter route-name and boot-message stubs with real Cloudflare Worker fetch handlers, standalone Bun local dev execution, and active admin UI wiring with safe Cloudflare binding placeholders, while verifying real in-process and generated-process smoke tests.
- Exact changed files:
  - `templates/starter/apps/api/src/index.ts` (Worker fetch export, real router/handler factory `createEdgeCmsApi`, CORS headers, health and public read routes)
  - `templates/starter/apps/api/wrangler.toml` (safe Cloudflare binding placeholders for DB, CACHE, MEDIA with zero credentials/account IDs)
  - `templates/starter/apps/api/package.json` (pinned devDependencies)
  - `templates/starter/apps/admin/src/index.ts` (Worker fetch export, `createAdminHandler`, admin UI HTML, `getAdminBootMessage` backwards compatibility)
  - `templates/starter/apps/admin/package.json` (pinned devDependencies)
  - `templates/starter/scripts/smoke.ts` (real generated-process smoke test: spawns API/admin surfaces, queries `/health`, validates real CMS JSON and admin HTML, cleanly tears down child processes)
  - `packages/create-app/src/index.test.ts` (added test verifying generated starter API and admin processes respond with real CMS JSON and admin UI)
  - `packages/create-app/templates/starter/` (synchronized bundled template via `prepack`)
  - `docs/reviews/2026-09-11-headless-cms-flash-execution.md` (updated overview table and appended receipt)
Prerequisites / frozen contract:
  - Preserved backward compatibility exports `createEdgeCmsApi()` and `getAdminBootMessage()`.
  - Zero hardcoded account IDs, production resource IDs, or secrets in templates.
  - Safe binding placeholders for D1 `DB`, KV `CACHE`, R2 `MEDIA`.
  - Basic authoring and public delivery do not require optional AI secrets.
Initial failing behavior and command:
  - Command: `bun scripts/smoke.ts` in starter template
  - Initial state: Starter was a static mock checking file existence and string equality on fixtures without launching any processes or testing HTTP endpoints. No Worker fetch handler or `wrangler.toml` existed in `apps/api/`.
Fix and observed behavior:
  - Wired real Worker fetch handlers (`export default { port, fetch }`) and factories (`createEdgeCmsApi`, `createAdminHandler`) in `apps/api/src/index.ts` and `apps/admin/src/index.ts`.
  - Added safe `wrangler.toml` with commented D1, KV, and R2 resource placeholders.
  - Implemented real process lifecycle management in `scripts/smoke.ts`, verifying HTTP 200 on API health, public read JSON matching seed fixture, and admin HTML UI before clean teardown.
  - Added `starts generated starter API and admin processes and verifies real CMS JSON and admin UI responses` test in `packages/create-app/src/index.test.ts`.
Commands / exit statuses / test counts:
  - `bun test packages/create-app/src/index.test.ts` (C03): Exit status 0 (14 pass, 0 fail, 73 expects)
  - `bun run --filter create-edgecms-app prepack` (C04): Exit status 0
  - `bun run check:package` (C05): Exit status 0
  - `bun run check:types` (C07): Exit status 0 (both api and admin typechecks clean)
  - `bun run check:all`: Exit status 0 (all test suites, typechecks, doc checks, package checks, and oxlint passed with 0 errors and 0 warnings)
Browser or runtime evidence:
  - Runtime: Bun 1.4.2 (darwin arm64). Subprocess generation and execution in temporary workspaces verified real HTTP endpoints on `localhost:8787` and `localhost:5173` with genuine JSON payloads and cache headers (`x-edgecms-cache: hit`).
Critic findings and disposition:
  - Skepticism critic: Confirmed that smoke validation is backed by real HTTP responses against running child processes rather than static file checks.
  - Security critic: Confirmed `wrangler.toml` and `.env.example` contain only generic placeholder values with zero leaked credentials or account IDs.
Proof: local, packaged
Not verified:
  - Remote Cloudflare deployment (requires real Cloudflare credentials; owned by F23).
Rollback and residual risk:
  - Low risk; changes are isolated to template files and generator tests.
Next eligible card or exact blocker:
  - F10 (Prove the consumer's first publish and restart) or F13 (Define and persist the reviewed intent).






