# Headless CMS gap implementation plan

Date: 2026-09-11. Baseline: `52af677b44cc33dcbdde2ff68e75fd379ba94f87`.

Status: **Planning deliverable; implementation pending.** Sources: [benchmark](../comparisons/2026-09-11-headless-cms-benchmark.md), [proposed ADR](../adr/2026-09-11-modular-composable-edgecms.md), [existing decisions](../architecture-decisions.md), [June deepening plan](2026-06-09-edgecms-architecture-deepening-implementation-plan.md).

## Scope and outcome

The current ticket produces the benchmark, ADR, this plan and their architecture index links. Allowed files are those four Markdown documents. Runtime code, dependencies, migrations, deployment configuration, historical goal boards and durable memory are outside this documentation change.

The subsequent implementation goal is a real, configurable consumer CMS that can be tested independently, deployed reproducibly, extended through typed contracts, and operated safely by editors and agents. Preserve tenant isolation, public/private content separation, existing route compatibility, offline behavior and command/version history semantics.

Work one bounded sub-ticket at a time. Reconcile each referenced gap with fresh source before editing; close work already satisfied by a later revision rather than repeating it. Read the skepticism and Worker playbooks before the relevant code changes. New file/package names below are proposed locations, not assertions that those APIs exist.

## Ranked candidate set

E/S references resolve to the benchmark's local/external evidence ledgers. Every candidate is queued; none is implemented by this documentation change. Verification, exact allowed areas, stop conditions and rollback are supplied by the owning ticket below. There are 18 credible candidates; `not_enough_evidence` is the reason not to pad this tranche to 100.

| ID | Priority / risk | Competitor source | Observable outcome and evidence | Owning ticket / proof | Claim and memory boundary |
| --- | --- | --- | --- | --- | --- |
| G01 | P0 / High | both | Generated project serves the real CMS and completes first publish [E1; S1, S9]. | T02, real consumer journey | Scaffold success is insufficient; proposed lesson. |
| G02 | P0 / Medium | edgecms_internal | A fresh generated dependency graph typechecks reproducibly [E10]. | T02a, fresh install/typecheck | Test on declared and supported runtimes; none. |
| G03 | P0 / Medium | edgecms_internal | Timing rejects wrong content and the route harness actually runs [E4, E10]. | T01, adversarial oracle cases | No benchmark result until timing succeeds; none. |
| G04 | P1 / Medium | both | Valid-content throughput can be compared at controlled offered loads [E4]. | T07a, benchmark receipts | No target RPS marketed as capacity; none. |
| G05 | P1 / High | edgecms_internal | Two app instances with different modules/tenants do not share runtime state [E2, E3]. | T03, isolated instance tests | Not a claim of a proven current tenant leak; none. |
| G06 | P1 / High | both | A trusted plugin has one contract and deterministic admission [E3; S3, S9]. | T04, graph/permission failures | No untrusted sandbox or public-route claim; none. |
| G07 | P1 / Medium | sonicjs | A packaged consumer imports supported runtime/contracts without monorepo aliases [E1, E2; S9]. | T02b, tarball consumer | Local package qualification is not publication; none. |
| G08 | P1 / Medium | edgecms_internal | A custom field works across editor, validation and exported schema [E3, E8; S4, S11]. | T06a, field consumer | Existing built-in fields stay compatible; none. |
| G09 | P1 / High | strapi | Managed collection definitions have one owner and previewable promotion [E8; S1, S2]. | T06b, drift and migration tests | Export alone is not a migration system; none. |
| G10 | P0 / High | edgecms_internal | Generic AI executes exactly the reviewed stored intent [E5]. | T05a, changed-model-output test | Import hashes already exist and are reused; none. |
| G11 | P0 / High | edgecms_internal | Duplicate requests and queue retries cannot repeat a committed mutation [E5; S16]. | T05b, concurrent retry/crash tests | At-least-once transport, durable idempotency; none. |
| G12 | P1 / High | strapi | An agent can discover permitted tools, preview and inspect durable results [E5; S8, S10, S12]. | T05c, adapter parity | MCP writes gated by G10/G11; none. |
| G13 | P1 / High | edgecms_internal | Faster public reads preserve visibility under cache races [E6]. | T07b, binding counts and race tests | No speed gain from weakened visibility; none. |
| G14 | P2 / High | edgecms_internal | Eligible D1 reads can use qualified session/replica semantics [E9; S7, S14]. | T07c, freshness/region evidence | Primary-write capacity remains bounded; none. |
| G15 | P1 / Medium | strapi | Editors complete first publish, locale editing and recovery with less assistance [E8; S2, S11]. | T06c, measured task sessions | Browser usability has not been tested here; none. |
| G16 | P1 / High | strapi | Releases have verified artifacts and compatible migration sequencing [E7; S1]. | T08, upgrade and rollback rehearsal | Existing deployed smoke is retained; none. |
| G17 | P1 / High | edgecms_internal | Operators can restore content/media and inspect usage/backlog [E6, E7]. | T09, recovery/fault receipts | Backup existence is not restore proof; none. |
| G18 | P2 / High | both | Hosting constraints and the actual cost of container portability are explicit [E7; S1, S9, S17]. | T10, adapter feasibility receipt | No Docker support before qualification; none. |

## Execution order and dependency gates

First implementation ticket: **T01, benchmark reliability**. Then isolate composition through T03 and finish the consumer through T02. T02a's dependency repair can be its own small ticket before T03. T04 follows the composition boundary; T06 follows T04. T05a can be taken as a separate urgent safety ticket before extending agent access, while preserving the same single-active-ticket rule.

```text
T01 measurement reliability ────────> T07a load evidence ──> T07b/c measured optimization
T03 instance composition ──> T02 consumer application ──> T08 release qualification
                       └──> T04 extension contract ────> T06 admin/schema journeys
T05a reviewed intent ──> T05b durable retry semantics ──> T05c MCP write adapter
T05b + T08 ──> T09 operational recovery
T03 + T08 + demonstrated hosting need ──> T10 portability decision
```

T07a also needs a working local/deployed application and controlled competitor installations. T08 includes T01–T06 results for whichever capabilities it releases. Optional features may remain disabled with documented scope; an unresolved High finding in an enabled feature blocks release.

## T01 — Repair the benchmark oracle and establish an honest baseline

**Goal:** measurement fails on wrong content, missing samples and unexecuted requests; the existing route benchmark loads successfully.

**Allowed areas:** `scripts/public-read-performance.ts`, its adjacent test, `apps/api/src/tests/benchmarks/benchmark-harness.ts`, `api-hot-paths.bench.test.ts`, and benchmark receipt documentation. Start with a scoped mock repair, then the HTTP oracle as a separate sub-ticket.

**Evidence:** the real asset service exports `DEFAULT_ASSET_UPLOAD_MAX_BYTES`, while the benchmark module mock omits it. Both benchmark tests fail before timing. The HTTP probe consumes bytes and checks only `response.ok`. Preserve the in-process harness's existing response assertion support.

**Implementation:** repair the incomplete mock at its owning test boundary; expose an injectable request/response oracle for the HTTP probe; validate expected media type and workload-specific CMS content; reject redirects to a different surface, HTML, malformed JSON, wrong tenant/entry and empty timing results. Give median and p95 budgets separate labels. Record sample count, errors, measurement mode and identity without promoting a user-supplied `remote` label into verified deployment evidence.

**Adversarial first test:** a HTTP 200 HTML response must fail the public-CMS workload. Other cases: fast wrong-tenant JSON, a business error envelope, timeout, no completed samples, and median below budget with p95 above it. A workload deliberately testing a denied operation has its own expected outcome and is not counted as successful public delivery.

**Existing checks:** `bun test scripts/public-read-performance.test.ts`; `bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts`.

**Stop / rollback:** no framework rewrite or production asset-service change merely to satisfy a mock. Stop if a route/security contract changes; classify that separately. Revert the harness changes if response consumption alters what is measured. Exit requires runnable tests and correct rejection behavior, not improved RPS.

## T02 — Deliver a working consumer application

**Goal:** a generated application can create and publish content through the actual admin, then serve the expected public JSON after a restart.

**Allowed areas:** `templates/starter/`, `packages/create-app/`, consumer packaging manifests and, after T03, a minimal proposed runtime package if required. `packages/create-app/templates/starter/` is generated by `prepare-pack.ts`; change the root template and regenerate. Avoid copying the entire monorepo into each consumer.

**T02a:** reproduce the fresh type dependency failure under the declared Bun 1.3.2 baseline and any newly supported runtime. Select and lock a verified compatible dependency set; test both generated workspaces. Do not hide incompatibilities by disabling typechecking. Improve failed child-process diagnostics in the test. The observed error is in resolved declarations, not evidence of a broken generated application function.

**T02b:** define the minimal package exports needed by a consumer, preserve the existing Eden contract, and replace boot-message stubs with the real Worker/admin wiring. Generate environment-specific binding examples and scripts for local development/build/migration without repository-private IDs or credentials. Validate missing required bindings with actionable setup errors; optional AI/integration setup should not prevent basic authoring.

**T02c:** pack locally, install into a fresh directory outside the workspace, launch actual local Worker/admin processes, and verify login → tenant → collection → entry → publish → public read → process restart → same persisted content. Use an isolated local fixture database; never substitute the starter's JSON seed-artifact check for this journey.

**Existing checks:** `bun test packages/create-app/src/index.test.ts`; `bun run check:package`; `bun run check:types`. The real generated-app browser/HTTP test and its invocation must be added in this ticket and documented as new checks. Run from the generated application, not a monorepo dependency fallback.

**Stop / rollback:** do not publish to a registry as part of local qualification. Stop on a runtime contract fork or unbounded package extraction. Keep compatibility exports and restore the prior generator if qualification fails; retain a clear statement of its limited behavior. No consumer-ready claim until the real journey passes.

## T03 — Isolate the existing application composition

**Goal:** two independently configured applications can run in the same test process without registry, metric, actor or tenant state leakage.

**Allowed areas:** `apps/api/src/app.ts`, `main.ts`, `contract.ts`, composition helpers under a proposed `apps/api/src/runtime/`, and directly affected plugin/observability factories. Maintain the default entry point. Migrate one dependency at a time.

**Implementation:** introduce explicit immutable composition options and per-instance registries/sinks; move environment-dependent initialization to the Worker bootstrap; supply binding factories at the valid runtime boundary. Preserve route registration order and authorization for both global and tenant aliases. Keep optional features out of excluded builds through actual import boundaries, not only runtime flags.

**First hypothesis:** constructing application B cannot clear A's hooks or overwrite A's configuration. Test import-without-binding-I/O, concurrent tenant requests, initialization once, missing required configuration and disabled-module routes. Controller/service tests should be able to inject dependencies without replacing unrelated modules.

**Existing checks:** `bun test apps/api/src/tests/app.contract.test.ts`; `bun test apps/api/src/tests/plugins/plugin-registry.test.ts apps/api/src/tests/plugins/plugin-loader.test.ts`; `bun test apps/admin/src/lib/eden-contract.test.ts`; `bun run check:types`. Add dedicated two-instance tests; existing passes alone do not satisfy the new invariant.

**Stop / rollback:** no route/auth weakening, global current-tenant variable or import-time D1 query. Revert the individual dependency migration through compatibility adapters if contracts or initialization timing regress.

## T04 — Unify trusted extension contracts

**Goal:** a consumer composes a trusted plugin without modifying the catalog's internal types or bypassing request policy.

**Allowed areas:** `packages/plugin-sdk/`, `apps/api/src/plugins/`, relevant schema contracts and `apps/admin/src/features/plugins/`. Depends on T03. First consolidate existing behavior; then add manifest admission as a separate sub-ticket.

**Implementation:** share one contract; validate identifiers, compatible versions, dependencies, binding requirements and route/operation names. Use deterministic initialization and per-app metadata. Distinguish veto-capable validation from post-commit effects. Preserve admin-only route admission until a separate public-plugin contract is approved and tested.

**First hypothesis:** duplicate route or operation ownership must fail composition rather than silently choose an implementation. Cover cycles, missing dependencies, unsupported SDK, unavailable optional modules, unauthorized operations, hanging hooks and no cross-instance mutation. Compile a real consumer plugin with one field and one authorized operation.

**Existing checks:** `bun test apps/api/src/tests/plugins/plugin-loader.test.ts apps/api/src/tests/plugins/plugin-registry.test.ts apps/api/src/tests/plugins/plugin-fields.test.ts`; `bun run check:package`; `bun run check:types`.

**Stop / rollback:** do not enable arbitrary code download, claim malicious-code sandboxing, or silently omit required policy hooks. Keep a legacy manifest adapter during migration. Roll back incompatible plugin admission without altering stored content.

## T05 — Bind agent actions to durable reviewed intent

**Goal:** every enabled agent mutation executes its authorized preview and can recover from retries without duplicate business effects.

**Allowed areas:** `apps/api/src/ai/ai.service.ts`, `ai.controller.ts`, `imports.service.ts`, `apps/api/src/commands/`, shared command schemas and the narrow persistence/auth boundaries required by the approved sub-ticket. New migrations require their own compatibility and recovery review.

**T05a, preview:** reproduce generic preview/execute divergence with a deterministic fake model returning different commands on its next generation call. Reuse the import service's stored payload/hash pattern. Bind receipts to actor, tenant, normalized payload, versions, policy/schema revision and expiry. Execute stored commands, recheck permissions and versions, and reject stale or changed intent. Dry-run audit writes remain permitted; content writes and external mutation effects do not.

**T05b, retries:** add durable idempotency and a defined mutation/audit/effect commit boundary. Use actual D1-supported primitives and verify concurrent claims. Return the prior committed result for duplicate intent; reject key/payload mismatch. Test crash after commit/before response, audit/queue failure, partial command batches, retry after timeout and queue redelivery. Persist retryable integration intent; do not treat an in-memory event emission as durable completion.

**T05c, adapters:** add permission-filtered discovery, reads, preview and receipt inspection through a proposed MCP adapter only after reviewing its protocol/auth contract. Write tools remain disabled until T05a/b pass. An adapter must not bypass the existing command service, confuse supplied actor metadata with authentication, or turn imported text into tool authority. Keep secrets and private fields out of tool discovery and logs.

**Existing checks:** `bun test apps/api/src/tests/commands/engine.test.ts apps/api/src/tests/ai/imports.service.test.ts`; `bun run test:schemas`; `bun run check:types`. Add regression coverage for generic AI execution, concurrent durable retry and the new adapter; the current import tests do not prove the generic route safe.

**Stop / rollback:** any payload mismatch, permission drift, cross-tenant receipt use or duplicate mutation is High and blocks agent-write expansion. Disable new agent writes while retaining reads/preview if rollout fails. A database migration rollback must preserve existing command/audit records; do not delete evidence to restore code compatibility.

## T06 — Complete composable modeling and editorial journeys

**Goal:** administrators and extension authors use the same field and operation semantics across modeling, editing, preview and recovery. Depends on T04; reconcile the June field-editor/lifecycle slices before coding.

**Allowed areas:** `apps/admin/src/features/collections/`, `features/entries/`, relevant shared field descriptors, `apps/api/src/collections/`, and narrowly affected versioning/sync UI. Split the following into separate tickets.

**T06a, fields:** pair the existing field renderer and schema generation with a shared descriptor; include defaults, serialization, locale and media/relation behavior. Test one consumer-defined field through valid/invalid edit, API storage, reload and export. Keep ArkType/TypeBox coexistence and current built-in field compatibility.

**T06b, schema ownership:** extend current collection export into canonical revisioned definitions and a previewable diff. Add explicit runtime-managed versus Git-managed ownership. Test reordered equivalent definitions, incompatible field removal, concurrent schema changes and an attempted UI edit to a managed definition. Separate physical migration approval from harmless metadata/config changes; never automatically drop content on startup.

**T06c, editor journey:** measure baseline first, then implement the most significant observed friction. Tasks include first publish, translate, pick media, inspect live versus draft, rollback and resolve offline conflict. Record success, time, errors and assistance. Initial proposed goal: at least four of five representative first-time editors publish a simple item within 15 minutes without operator assistance; this is a small pilot target, not a statistically general usability claim. Verify keyboard flow, error focus, a narrow mobile viewport and no lost unsaved content.

**Existing checks:** `bun test apps/admin/src/features/collections/components/collection-form.test.tsx apps/admin/src/features/collections/components/collection-config-export.test.ts`; `bun test apps/admin/src/features/entries/components/entry-form-schema.test.ts apps/admin/src/features/entries/components/entry-form.layout.test.tsx`; `bun test apps/admin/src/features/sync/conflict-resolver.test.tsx`; `bun run smoke:e2e:local` with a configured isolated local application.

**Stop / rollback:** stop on lost content, ambiguous publication state, inaccessible controls or conflicting schema authority. Ship field/ownership modes opt-in; preserve stored values and existing editor paths on rollback. No general admin redesign is included.

## T07 — Measure load, then optimize the owning bottleneck

**Goal:** compare valid-content latency and throughput, then produce a measurable improvement with unchanged visibility and isolation. Depends on T01 and a working application.

**Allowed areas:** benchmark scripts and receipts first; then only the identified functions in `public/`, `cache/`, `database/`, relation queries or effect delivery. Each optimization requires a separate scoped ticket and before/after receipt.

**T07a:** implement the benchmark's controlled-installation, dataset, open-loop and correctness protocol. Existing HTTP probe flags cover mode/base URL/path/samples/warmup only; concurrency/load control is new work. Record exact competitor revisions and matched route payloads. Distinguish error responses and generator-dropped requests from successful throughput.

**T07b:** profile the highest-cost route/cache cohort, reduce repeated binding calls, improve indexes or bound relation expansion as indicated. Test a publish/unpublish racing a slow cache fill; verify wrong-tenant, private, future and withdrawn entries stay excluded. Specify acceptable staleness and a strict withdrawal policy before claiming immediate revocation. Only optional post-commit work may move off the response path.

**T07c:** qualify a session-aware D1 adapter against actual Drizzle/runtime behavior. Keep appropriate reads on the primary; prove bookmarks and authoritative checks meet freshness requirements. Measure `served_by` evidence where available. Do not enable replicas merely by assuming a dashboard switch changes direct-binding queries. Consider tenant partitioning only after saturation and fairness evidence.

**Existing checks:** `bun test scripts/public-read-performance.test.ts`; `bun test apps/api/src/tests/public/public.service.test.ts apps/api/src/tests/cache/cache-warming.test.ts`; `bun run perf:public-read:local --path '<verified tenant public path>'` against a prepared local fixture, replacing the placeholder. Run the new load harness through its documented invocation once implemented. Hosted load testing needs a specifically provisioned target and budget; it is not part of this documentation ticket.

**Stop / rollback:** stop load escalation on any visibility/isolation defect or breached experiment limit. Roll back the individual optimization if it lacks measurable benefit or increases errors, binding cost or tail latency beyond the declared tolerance. Cache warmup may be repeated only after confirming valid generation/visibility.

## T08 — Qualify releases and deployment profiles

**Goal:** an operator deploys a known artifact, upgrades safely and has a realistic recovery path.

**Allowed areas:** `.github/workflows/`, package/build manifests, `apps/api/wrangler*.toml`, `scripts/check-release-readiness.sh`, smoke/release checks and `docs/deployment-runbook.md`. Depends on T02 and the enabled feature gates.

**Implementation:** produce a release manifest linking source, dependency lock, runtime/plugin/API versions, admin asset hashes and migration revision. Promote tested artifacts or explicitly identify environment-specific rebuilds. Retain existing health and admin smoke; make required binding readiness fail closed while named optional services may degrade. Rehearse an upgrade with old/new compatible schema and authenticated/public smoke, then rehearse the actual recovery procedure. Qualify the unified profile before separate admin hosting.

**Existing checks:** `bun run check:release`; `bun run build`; `bun run check:all`; configured local smoke. Remote smoke/deployment and database restore are a later explicitly scoped release action. No deployment or migration commands were executed for this plan.

**Stop / rollback:** do not equate Worker rollback with data rollback. Stop for a migration incompatible with the currently running version, wrong environment binding, mismatched artifact or failed core readiness. Expand/contract changes must allow code rollback; destructive contraction requires verified recovery evidence.

## T09 — Prove operational recovery and bounded resource use

**Goal:** restore real content and referenced assets, replay integrations and identify a noisy tenant without losing mutation evidence.

**Allowed areas:** existing `system/`, `observability/`, `webhooks/`, backup/export tooling and runbooks, narrowed before implementation. Depends on T05b and T08 for affected mutation/release behavior.

**Implementation:** measure actual restore time and recovery point against declared targets; verify a collection, entry/version, media reference and authorization after restore. Add effect/job inspection and replay with durable identities, backlog/error indicators and per-tenant usage/budget limits. Define retention for content versions, audit and retry records. Export/import tests must demonstrate a meaningful round trip, not merely a file download.

**Verification:** design isolated local failure tests and a disposable-environment recovery drill; add exact commands with the implementation. Existing `bun run check:all` is regression evidence only, not restore proof. Compare restored content hashes/relations and confirm authorization and integration replay behavior.

**Stop / rollback:** no destructive production restore/cleanup under a documentation or local-test authorization. Prevent budget enforcement from discarding committed audit records or silently deleting queued work. Disable optional reporting on regression while preserving durable operation history.

## T10 — Decide portability from an exercised adapter

**Goal:** establish whether a real customer requirement justifies generic container support and its maintenance cost.

**Allowed areas:** an isolated prototype, proposed provider boundaries and a qualification receipt. Depends on a stable T03 interface and actual hosting requirements. This is a decision gate, not a commitment to rewrite storage.

Compare the Cloudflare profile with one real container stack. Exercise the same create/edit/publish/read/asset/retry behavior using actual storage and queue implementations. Include backup, scheduling, secrets, process restarts, concurrency and supported runtime requirements. Record unsupported capabilities and operational costs. A Docker wrapper around Wrangler development mode does not pass.

**Verification:** reuse the consumer/operation contract suite and add adapter-specific tests with documented commands during the spike. Stop if portability spreads provider branching into business services or duplicates the authorization/command engine. Either record the supported subset and follow-up ADR, or close the spike as deferred with concrete reasons. Do not advertise generic hosting from an incomplete prototype.

## Proof tiers and completion rules

| Tier | Required evidence | Insufficient substitute |
| --- | --- | --- |
| Local source/test | Exact revision, behavior tests, diagnostics and compatible dependency graph. | A helper/schema file or a checklist entry. |
| Packaged consumer | Fresh tarball installation, real HTTP/admin journey and persistent data. | Monorepo tests, boot messages or a JSON fixture artifact. |
| Merge / CI | Scoped commit, merged revision and checks on that revision. | Dirty local passes or a previous SHA. |
| Deploy / runtime | Artifact/version/environment identity and actual authenticated/public checks. | A configured URL or a mode flag named `remote`. |
| Persisted / recovery | Repeated read after restart, durable retry receipts and restore evidence. | An HTTP 200 or emitted in-memory event. |
| Performance / usability | Workload, samples, correctness, cache/region/load details; observed editor task results. | A target constant, source inspection or a vendor chart. |

For risky changes, save the ticket's concrete hypotheses under `docs/adversarial-hypotheses/` before coding. Select the highest-value failing behavior test, implement the smallest fix, then repeat only for justified hypotheses. Run the appropriate security, data, AI, performance, admin and release critics. A new feature idea does not expand the active ticket.

## Planning verification receipt

The native tool registry did not expose subagent spawning. For this separate documentation tranche, one operator performed SonicJS Scout, Strapi Scout, EdgeCMS Scout, Judge/Skeptic and Worker/Integrator roles sequentially during discovery, ranking, writing and verification. These are self-review roles, not independently dispatched agents. The historical loop's state and delegation rules are unchanged.

| Check | Result and implication |
| --- | --- |
| Initial source state | Clean `main` at the baseline SHA above. |
| `bun test scripts/public-read-performance.test.ts packages/create-app/src/index.test.ts` | **19 pass, 1 fail**, 75 assertions, Bun 1.4.0; generated starter typecheck fails. |
| Fresh generated-project diagnostic | Install succeeds with TypeScript 5.9.3 and `@types/bun` 1.4.2. Both workspace typechecks exit 2. Errors include TS2694 for `node:util.TextEncoderEncodeIntoResult`, TS2552 for `ConnectionOptions`/`KeyObject`, and TS2304 for `TLSSocket` inside `bun-types`. Pinning the compatible toolchain is T02a; exact compatibility under Bun 1.3.2 remains unverified. |
| `bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts` | **0 pass, 2 fail** before timing. The mocked asset service omits `DEFAULT_ASSET_UPLOAD_MAX_BYTES`; the real service exports it. T01 owns the fixture correction. |
| `bun run check:docs` | Pass: existing public-documentation claim scan and local-link check. |
| Changed-document validation | Pass: the repository claim scanner accepted all four changed documents. A scoped Python check verified 50 local links, whitespace, all 18 candidate IDs, all 10 ticket headings, Proposed ADR status and byte-preservation of the earlier architecture decisions. The 18 external source links were researched through primary-source browsing. |
| `git diff --check` and final file scope | Pass; changes are limited to this plan, the benchmark, the proposed ADR and the architecture decision index. No runtime source was changed. |
| Full build, browser usability, comparative/deployed load, deployment, migration, publication | Not run for this documentation-only change. No corresponding completion claims. |

### Skeptic disposition

Scope: architecture and planning accuracy. Evidence: current source inspection, primary competitor documentation and the failed/passed local checks above. The baseline failures are newly observed in this review and predate the documentation edits; they are not asserted to be caused by those edits.

High product gates: first consumer application is not qualified; generic AI intent binding and durable retry semantics need negative proof before expansion; migration/recovery and load performance remain unqualified. These block the respective implementation/release claims. The planning deliverable can be completed while accurately documenting them.

Architecture checks: an existing factory, plugins, collection export, optimistic versions, import hash preview, versioned snapshots and deployed smoke were preserved in the assessment. Proposed boundaries do not repeal ArkType/TypeBox or require a framework replacement. Optional hosting profiles remain explicitly unqualified.

Proposed lesson: a generated package with passing artifact/fixture checks may still fail to serve the real product. Gate adoption claims on a fresh consumer's actual HTTP/admin/persistence journey. Keep this as a proposal here; the existing claim-hygiene memory already covers the broader rule and was not changed.

Final audit: **PASS for the documentation scope.** All 18 candidates map to a ticket with evidence, scope and proof; local links resolve; existing decisions remain unchanged; no runtime changes or fabricated performance results. Implementation and release readiness remain unqualified. Documentation completion does not close any implementation ticket or the historical competitive loop.
