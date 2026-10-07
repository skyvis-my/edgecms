# EdgeCMS headless CMS benchmark

Date: 2026-09-11. Repository baseline: `52af677b44cc33dcbdde2ff68e75fd379ba94f87` (`main`, initially clean).

This is a source-verified architecture and capability benchmark, with local test receipts. It is not a completed comparative load test. Competitor behavior comes from primary documentation accessed on this date; exact executable versions must be pinned when running comparative workloads. Vendor latency claims are excluded.

Decision: prioritize a working consumer application, reliable measurement, explicit composition, and safe agent execution. Keep the Cloudflare-first architecture. Follow [the proposed ADR](../adr/2026-09-11-modular-composable-edgecms.md) and [implementation plan](../plans/2026-09-11-headless-cms-gap-implementation-plan.md).

## Findings before feature expansion

| Priority | Verified finding | Consequence | Evidence / ticket |
| --- | --- | --- | --- |
| P0 | The source starter API returns route names and prints a message; its admin counterpart is a boot-message module. | A generated project is not yet a running CMS. Scaffold tests cannot establish installation-to-publishing success. | E1; T02 |
| P0 | The HTTP performance probe accepts any successful HTTP response and samples sequentially. The in-process benchmark currently fails during module loading. | Neither trustworthy public-content throughput nor current route timing is established. | E4, E10; T01 |
| P0 before expanding agent writes | Generic AI execution generates commands again on each invocation; its preview is not an immutable execution receipt. | A later execution can differ from what was reviewed. The import workflow already supplies a useful stored-payload precedent. | E5; T05 |
| P1 | `createApp()` exists, but startup environment, metrics, plugin metadata and registry state remain module-scoped. | Independent application instances and consumer composition require isolation work. This is source evidence of coupling, not proof of a deployed tenant leak. | E2, E3; T03–T04 |
| P1 | CI rebuilds each deployment, applies D1 migrations before deployment, then runs health and admin smoke checks. | Promotion must prove artifact identity, compatible migrations and recovery, beyond a successful health response. | E7; T08 |

The highest-value change is completing these operational paths, not increasing the number of schema helpers or advertised features.

## Comparison by improvement axis

The reference column identifies a concrete practice to evaluate. It is not a numerical ranking of overall product quality. Feature availability can depend on the selected version, plugin and edition.

| Axis | Relevant competitor reference | EdgeCMS today | Recommended improvement |
| --- | --- | --- | --- |
| Modularity | Payload config-transform plugins and SonicJS application/core separation [S4, S9]. | Vertical feature slices and three packages exist; application startup is tightly coupled [E1–E3]. | Parameterize the existing factory; define a small application composition contract; extract a runtime package only for the first real consumer. |
| Composability | Strapi exposes server/admin plugin APIs; Payload composes configuration; Sanity extends Studio through plugins [S3, S4, S11]. | Hooks, fields, AI tools, admin menus and constrained plugin routes exist [E3]. | One validated manifest and deterministic registration order; typed server services and admin extension slots; prevent competing ownership of an operation. |
| Testability | Payload's Local API permits direct operation calls; Cloudflare documents tests in its runtime [S5, S15]. | Services are separable, but the route benchmark replaces many imported modules; two timing tests currently fail [E2, E10]. | Isolated app instances, shared behavior tests through service/HTTP adapters, real local Worker binding tests, and a fresh consumer smoke. |
| Latency | SonicJS provides the nearest deployment-family comparison; Payload also documents Workers and D1 support [S6, S7, S9]. | Versioned public snapshots exist; current targets are 50 ms local and 100 ms deployed, without a fresh measured receipt [E4, E6]. | Repair the oracle, count binding calls, then optimize measured warm and miss paths separately. |
| Throughput | Compare each runnable CMS under the same logical workload; single-primary D1 execution still constrains uncached work [S13]. | Sequential sampling is not a saturation test [E4]. | Measure valid completions at fixed offered rates, queue lag, per-tenant fairness and database saturation. |
| Customizability | Strapi custom server/admin extensions, Payload configuration plugins, and Sanity Studio plugins [S3, S4, S11]. | Trusted catalog is compiled into the application; field validation and rendering have separate switches [E3, E8]. | Typed configuration, one plugin contract, renderer registration, schema compatibility checks, extension upgrade tests. |
| Admin ease of use | Strapi's visual builder and Sanity's extensible editor are useful modeling/editorial references [S2, S11]. | Real collection export, locales, version history, rollback and conflict UI exist [E8]. | Measure the complete first-publish journey, improve the largest observed friction, and verify keyboard/mobile/error recovery. Source inspection is not usability proof. |
| Agent-native operation | Strapi, Payload and Directus now document MCP integrations [S8, S10, S12]. | Typed commands, optimistic versions, dry-run handling and AI import preview hashes exist; no MCP implementation was found in the searched application/package sources [E5]. | A common discover → preview → authorize → execute → inspect receipt path. Add MCP as a thin adapter after the write gate is proven. |
| Deployment and upgrades | Strapi offers a generated application, build/start lifecycle and hosted deployment path [S1]. | Working repository deployment pipelines exist, but the consumer starter does not run the CMS [E1, E7]. | Ship a reproducible consumer project with explicit bindings, migration compatibility, artifact promotion and restore checks. |
| Operability and cost | Compare the full deployed service, not framework request overhead alone [S1, S6, S13–S16]. | D1, KV, R2, Queues and scheduler bindings are configured [E7]. | Expose required/optional dependency readiness, per-tenant budgets, traceable effects, retention, backup recovery and measured cost per valid workload. |

## Deployment model benchmark

| Product | Documented model | What EdgeCMS should learn | Boundary |
| --- | --- | --- | --- |
| Strapi | Node application plus database, built admin assets, self-hosting or Strapi Cloud; the admin can be hosted separately [S1]. | A customer-owned application with configuration, extensions, predictable build and upgrade steps. | Adopt the product lifecycle; do not introduce a Node server merely to resemble Strapi. |
| Payload | Next.js application deployment, with Docker and Cloudflare guides; a separate D1 adapter is documented [S6, S7]. | Consumer-owned typed configuration and direct service composition. | Describing Payload as unable to use Workers or D1 would be inaccurate. |
| Directus | Documented self-hosted deployment, including Docker, and hosted service options [S17]. | Clear storage, database, extension and operations setup. | A familiar container interface does not remove the need to operate its dependencies. |
| SonicJS | Application/core package separation; current repository documentation covers Cloudflare and Docker/SQLite [S9]. | Working create-app output and a core package consumed outside its development repository. | The repository's performance advertising is not an independently matched measurement. |
| Sanity | Studio is a browser application that can be hosted separately; it still consumes Sanity APIs and Content Lake [S18]. | Separate editorial UI configuration from content delivery contracts. | Self-hosting Studio does not mean self-hosting the complete data backend. |
| EdgeCMS | `wrangler.toml` routes API requests through the Worker and serves admin static assets; D1/KV/R2/Queues/DO bindings and staging/production workflows exist [E7]. | Retain the simple default, package it for consumers, and qualify optional profiles independently. | A customer-owned Cloudflare account is a valid deployment model, but it is not generic Docker/on-premises portability. |

Proposed profiles: unified Worker + admin is the first supported consumer target; separate static admin is optional after cookie/CORS/CSRF tests; a separate public delivery Worker needs a measured bundle or traffic-isolation benefit. Dedicated tenant deployments can reuse the same artifact with separate resources when justified. Generic containers remain a feasibility milestone requiring real database, cache, object storage, queue and scheduler adapters. A Dockerfile wrapping local emulation is not production support.

Strapi's development-only model builder and code-carried content types illustrate the need for explicit schema promotion [S1, S2]. EdgeCMS already has runtime collection editing and configuration export [E8]. Preserve that default; add an opt-in managed-schema mode with a versioned diff and one designated owner. Content editing, collection definitions, and physical database migrations are separate operations.

## Performance results and measurement limits

| Measurement | Current result | What it proves |
| --- | --- | --- |
| Performance helpers + starter tests | 19 pass, 1 fail, 20 tests; Bun 1.4.0. | Existing helper/scaffold behavior and a generated-project typecheck defect. |
| In-process API benchmark | 0 pass, 2 fail before timing, due to a missing export in the asset-service mock. | Current timing baseline is unavailable; no latency number should be inferred. |
| Local Worker end-to-end latency | Not measured in this review. | Requires the actual Worker and local bindings. |
| Deployed EdgeCMS latency / valid RPS | Not measured in this review. | Requires a versioned deployment, workload, cache and region receipt. |
| Strapi / Payload / Directus / SonicJS comparative RPS | Not measured in this review. | Requires pinned, controlled installations. |
| Sanity service latency | Not measured; separate hosted-service lane. | Does not provide a comparable self-hosted database or CPU-cost experiment. |

The in-process harness supports response assertions, but its `overBudget` predicate uses the median. Its default 1 ms budget is neither a Worker CPU measurement nor a p95 result. The HTTP probe checks `response.ok`, so HTML, the wrong CMS tenant, or an incorrect success envelope can be timed as success. Its empty-array evaluator also returns a passing zero p95; the CLI currently prevents a zero sample count. Repair and test these distinct boundaries [E4].

### Reproducible benchmark protocol

T01 defines the measurement contract; T07 implements the comparative harness. These are proposed experiments, not existing command names or results.

1. **Freeze the experiment.** Record each exact release/commit, lockfile or image digest, plugins, edition, host/plan, CPU/RAM, database placement, indexes, connection limits, cache settings, compression and load-generator location. Capture EdgeCMS Worker version and compatibility date. Use isolated test environments with synthetic data and bounded load budgets.
2. **Match logical results.** Use common seeded articles, authors, categories, relations, locales, publication dates and assets. Exercise detail, paged list, filtered list, authenticated edit, publish/unpublish and a declared read/write mix. Start with 10,000 and 100,000 entries, one and 100 tenants, and relation depths zero and two. These are proposed test sizes. Adapt the same business operation to each API; compare matched payloads rather than forcing identical URLs.
3. **Separate execution lanes.** Report in-process mocked work, local Worker binding integration, deployed uncached backend work, warm application cache, and CDN hits separately. Compare backend-only and production-cache configurations in distinct rows. An application-cache bypass header does not establish a database cache miss. Confirm cache state using response evidence and binding telemetry. A first request is not proof of isolate cold start.
4. **Drive offered load independently of response time.** Proposed stages are 25, 50, 100, 250, 500 and 1,000 requests/second, stopping earlier on failure. They are exploration steps, not promised capacity. Use a declared warmup, five-minute measured stages and three repetitions where budget allows; label fewer repetitions provisional. Record offered, started, completed, valid, failed and dropped counts. Avoid hiding load-generator saturation or coordinated omission.
5. **Require business correctness.** Validate media type, decoded payload, expected tenant, entry identity, locale, publication visibility and expected mutation version. Report valid completed requests/second, p50/p95/p99 of full responses, error rate, bytes, binding counts, D1 rows/read-write work, cache ratio, Worker CPU and queue age. Count wrong results as failures even when fast. Report failed-request timings separately rather than removing them from the evidence.
6. **Probe failure and contention.** Include cache stampedes, one noisy tenant, large relation pages, publish racing with a cache fill, stale preview, duplicate command submission, queue redelivery, and a slow integration. Bound queue depth and restore steady state between runs. Abort on any data-isolation/visibility failure; stop increasing load when an agreed error/latency/backlog limit is exceeded.
7. **Evaluate outcomes.** Preserve existing 50 ms local and 100 ms deployed p95 goals as scoped goals, not universal guarantees. Define each route/cache/region cohort before testing. A provisional optimization must improve a measured metric without degrading correctness or exceeding an agreed regression tolerance. Show variance and sample counts; do not rank small overlapping differences as wins.

For cost, record dated provider prices at execution time and compute workload totals from observed usage. Include idle application/database cost, requests, CPU, storage, egress, cache reads/writes, observability and operating effort. Report incremental workload cost separately from a complete supported deployment. No lower-cost claim is established here.

### Scaling constraints that affect the plan

D1's database execution is a throughput boundary; more Worker instances do not make one primary database's writes unlimited [S13]. Read replication requires the Sessions API, and writes still reach the primary [S14]. No `withSession` usage was found in the searched `apps`/`packages` TypeScript/JSON sources; the inspected `createDb` wraps the D1 binding directly [E9]. Qualify a session-aware adapter and consistency policy before promising replica-backed global reads.

Queues use at-least-once delivery [S16]. Durable idempotency and bounded recovery belong in the design. Moving every effect to `waitUntil` would not establish durable audit or delivery; classify critical committed facts separately from retryable fanout. Optimize binding calls before changing the HTTP framework.

## Evidence ledger

Local references describe the baseline revision above. Proposed files and capabilities in the plan are not current product evidence.

| ID | Source inspected | Finding / preservation rule |
| --- | --- | --- |
| E1 | [Source starter API](../../templates/starter/apps/api/src/index.ts), [bundled admin](../../packages/create-app/templates/starter/apps/admin/src/index.ts), [generator package](../../packages/create-app/package.json), [prepare-pack](../../packages/create-app/scripts/prepare-pack.ts) | Stub application; package is private; root template is copied into the bundled template. Edit the source of truth. |
| E2 | [Application factory](../../apps/api/src/app.ts), [Worker entry](../../apps/api/src/main.ts), [Eden contract](../../apps/api/src/contract.ts) | Existing zero-argument factory; startup state and controller composition need isolation. |
| E3 | [Registry](../../apps/api/src/plugins/plugin-registry.ts), [loader](../../apps/api/src/plugins/plugin-loader.ts), [catalog](../../apps/api/src/plugins/trusted-plugin-catalog.ts), [SDK](../../packages/plugin-sdk/src/index.ts) | Global registry/loaded metadata; trusted static catalog; route checker admits only the plugin's admin namespace. This is not an untrusted-code sandbox. |
| E4 | [HTTP probe](../../scripts/public-read-performance.ts), [in-process harness](../../apps/api/src/tests/benchmarks/benchmark-harness.ts), [goals](../../apps/api/src/observability/performance-goals.ts) | Sequential HTTP samples and status-only oracle; median budget; targets are not deployed measurements. |
| E5 | [AI service](../../apps/api/src/ai/ai.service.ts), [import service](../../apps/api/src/ai/imports.service.ts), [command engine](../../apps/api/src/commands/engine.ts), [envelopes](../../packages/schemas/src/commands.ts) | Generic execution regenerates; import apply reuses hashed stored payload; optimistic versions already exist; dry runs can write audit records. |
| E6 | [Public service](../../apps/api/src/public/public.service.ts), [snapshot service](../../apps/api/src/cache/snapshot.service.ts) | Tenant/locale/versioned snapshots and publication timing logic already exist. |
| E7 | [Wrangler configuration](../../apps/api/wrangler.toml), [staging workflow](../../.github/workflows/deploy-staging.yml), [production workflow](../../.github/workflows/deploy-production.yml), [runbook](../deployment-runbook.md) | Static assets and API deployment; migrations before deploy; health accepts `ok` or `degraded`; admin smoke already exists. |
| E8 | [Collection form](../../apps/admin/src/features/collections/components/collection-form.tsx), [config export](../../apps/admin/src/features/collections/components/collection-config-export.ts), [entry form](../../apps/admin/src/features/entries/components/entry-form.tsx), [field renderer](../../apps/admin/src/features/entries/components/field-renderer.tsx), [field schema](../../apps/admin/src/features/entries/components/entry-form-schema.ts), [conflict resolver](../../apps/admin/src/features/sync/components/conflict-resolver.tsx) | Existing modeling/editorial/offline features should be integrated and measured, not declared absent. |
| E9 | [Database factory](../../apps/api/src/database/db.ts), [repository scripts](../../package.json) | Direct D1 adapter; declared Bun/CI baseline differs from this machine's Bun 1.4.0. |
| E10 | [Starter tests](../../packages/create-app/src/index.test.ts), [template dependencies](../../templates/starter/package.json), [route benchmark](../../apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts), [asset exports](../../apps/api/src/assets/assets.service.ts) | Fresh starter typecheck failure and incomplete benchmark module mock, both observed before documentation edits. |

## Primary external sources

All accessed 2026-09-11. Facts are documentation claims; no competitor installation or paid-feature entitlement was independently tested. Do not use marketing comparison tables as experimental evidence.

| ID | Source | Used for |
| --- | --- | --- |
| S1 | [Strapi deployment](https://docs.strapi.io/cms/deployment) | Application lifecycle, hosting, build/admin separation and schema promotion. |
| S2 | [Strapi Content-Type Builder](https://docs.strapi.io/cms/features/content-type-builder) | Visual modeling and development-only builder. |
| S3 | [Strapi plugin development](https://docs.strapi.io/cms/plugins-development) | Server/admin extension surfaces. |
| S4 | [Payload plugins](https://payloadcms.com/docs/plugins/overview) | Config-transform composition. |
| S5 | [Payload Local API](https://payloadcms.com/docs/local-api/overview) | Direct operation interface as a testability/composition reference. |
| S6 | [Payload deployment](https://payloadcms.com/docs/production/deployment) | Next.js, Docker and Cloudflare deployment documentation. |
| S7 | [Payload SQLite and D1](https://payloadcms.com/docs/database/sqlite) | Separate D1 adapter; avoid false edge-exclusivity claims. |
| S8 | [Payload MCP plugin](https://payloadcms.com/docs/plugins/mcp) | Existing agent tooling reference. |
| S9 | [SonicJS repository](https://github.com/SonicJs-Org/sonicjs) | Core/application separation and documented deployment profiles. |
| S10 | [Strapi MCP](https://docs.strapi.io/cms/features/strapi-mcp-server) | Current MCP and scoped-operation reference. |
| S11 | [Sanity Studio plugins](https://www.sanity.io/docs/studio/studio-plugins) | Composable editorial customization. |
| S12 | [Directus MCP](https://directus.com/docs/guides/ai/mcp) | MCP integrated with existing permissions. |
| S13 | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) | Database execution/capacity boundaries. |
| S14 | [D1 read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/) | Sessions, replica consistency and primary writes. |
| S15 | [Workers testing](https://developers.cloudflare.com/workers/testing/) | Runtime integration evidence. |
| S16 | [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) | At-least-once effects and retries. |
| S17 | [Directus self-hosting](https://directus.com/docs/self-hosting/overview) | Operator-managed deployment reference. |
| S18 | [Sanity Studio deployment](https://www.sanity.io/docs/studio/deployment) | Static Studio versus hosted content backend. |

## Relationship to earlier work

The [June architecture plan](../plans/2026-06-09-edgecms-architecture-deepening-implementation-plan.md) remains the predecessor for public delivery, lifecycle, media and field-editor deepening. Reconcile its slices against source before implementing overlapping work. Do not reuse the old architecture review as a current defect list.

The existing [competitive loop state](../goals/sonicjs-strapi-next-500-loop/state.yaml) records 230 met and 270 proposed candidates, with `complete: false`. Those are recorded planning counts, not independently verified end-to-end product parity. This review does not modify that board or restart its agent workflow. The new plan selects 18 evidence-backed gaps; `not_enough_evidence` applies to expanding this tranche to 100 distinct, justified candidates.
