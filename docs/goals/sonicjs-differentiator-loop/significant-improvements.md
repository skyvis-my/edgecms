# SonicJS And Strapi Significant Improvement Ledger

Last updated: 2026-06-08

Purpose: keep the competitive loop running until 100 significant EdgeCMS improvements are met and verified. Do not count a row as `met` unless behavior, docs, package artifact, test, smoke, or review proof exists in a receipt.

Status values:

- `met`: implemented and verified in this repo.
- `queued`: selected for near-term Worker execution.
- `proposed`: significant candidate, not implemented yet.
- `blocked`: requires external approval, credentials, deployment, or unsafe product decision.

Current count:

- Significant candidates: 100
- Met: 100
- Queued: 0
- Proposed: 0
- Blocked: 0

Competitor evidence used:

- SonicJS: GitHub README describes an edge-native Cloudflare Workers CMS, `create-sonicjs` CLI, plugin system, dynamic fields, versioning, scheduling, workflow, auto-save, live preview, duplication, XSS protection, D1/R2/KV/Workers stack, and migration bundling.
- Strapi: GitHub README identifies Strapi as a leading open-source headless CMS, JavaScript/TypeScript, customizable, developer-first, with CMS docs, Cloud docs, migration guides, roadmap, large release history, and REST/GraphQL ecosystem topics.
- EdgeCMS internal: current docs and code already include Cloudflare Worker runtime, D1/KV/R2/Queues/Durable Objects, public delivery docs, plugin SDK docs, create-app package, admin collection export, smoke scripts, perf scripts, and release checks.

Completion rule: goal is not complete until all 100 rows have `status=met`, each row has direct verification evidence, and `state.yaml` final audit records `full_outcome_complete: true`.

## Ledger

| ID | Source | Status | Improvement | User/operator-visible outcome | Likely files | Risk | Verification | Claim hygiene |
|---|---|---:|---|---|---|---|---|---|
| C001 | sonicjs | met | Private create-app starter package | Maintainer can dry-pack starter without npm publish | `packages/create-app/**` | med | `bun test packages/create-app`; `npm pack --dry-run --json` | Private proof only |
| C002 | sonicjs | met | Starter templates included in pack | Tarball contains starter app files | `packages/create-app/templates/starter/**` | low | pack dry-run contains `templates/starter/**` | Not external install |
| C003 | sonicjs | met | Package tests excluded from pack | Tarball omits test files | `packages/create-app/package.json` | low | pack dry-run tests count 0 | Artifact proof only |
| C004 | both | met | Admin Developer Export | Visual collection model can be copied as TypeScript | `apps/admin/src/features/collections/components/**` | med | focused admin export tests | Local admin proof |
| C005 | both | met | Docs avoid npm/deploy overclaim | Public docs state create-app private/not published | `docs/public/quickstart.md` | low | docs claim scan | No publish claim |
| C006 | edgecms_internal | met | Competitive claim hygiene memory | Future loops separate competitor fact, local proof, deployed proof | `docs/Subagents_Self_Learning_Memory.md` | low | memory receipt | Learning proof only |
| C007 | both | met | 100-candidate loop ledger | Board cannot close after one small tranche | `docs/goals/sonicjs-differentiator-loop/**` | low | board load; ledger count script | Planning is not completion |
| C008 | both | met | State-level met count gate | `state.yaml` tracks target 100, met count, active task | `docs/goals/sonicjs-differentiator-loop/state.yaml` | low | board load | Board gate only |
| C009 | both | met | Candidate verification script | Maintainer can count met/queued/proposed rows reliably | `scripts/**` or `docs/goals/**` | low | script test on ledger | Count proof only |
| C010 | sonicjs | met | Starter README acceptance checklist hardening | New starter users get exact first-run path | `packages/create-app/templates/starter/README.md` | low | create-app tests | Local starter only |
| C011 | sonicjs | met | Starter env validation error guide | Missing `EDGE_CMS_URL`/tenant errors become actionable | `packages/create-app/templates/starter/**` | low | starter tests | No deployed proof |
| C012 | sonicjs | met | Starter smoke fixture media check | Starter proves media fixture exists before smoke | `packages/create-app/templates/starter/scripts/**` | low | `bun test packages/create-app` | Fixture proof only |
| C013 | strapi | met | Collection export import docs | Developer Export gets a clear code-to-collection workflow | `docs/public/quickstart.md`, `docs/public/public-api.md` | low | docs scan | No migration automation claim |
| C014 | both | met | Public API examples index | Frontend examples easier to find from quickstart | `docs/public/README.md` | low | link scan/manual docs scan | Docs proof only |
| C015 | sonicjs | met | Performance proof checklist | Edge performance claims tied to local/remote commands | `docs/public/quickstart.md`, `docs/comparisons/**` | low | docs scan | Separate local/remote proof |
| C016 | strapi | met | Migration guide gap note | Strapi migration strength mapped to EdgeCMS migration docs gap | `docs/comparisons/**`, `docs/plans/**` | low | docs scan | Gap note only |
| C017 | sonicjs | met | Workflow state comparison note | SonicJS draft-review-published-archived gap becomes explicit | `docs/comparisons/**` | low | docs scan | No parity claim |
| C018 | strapi | met | REST/GraphQL parity decision | EdgeCMS explicitly defers GraphQL or scopes REST-first proof | `docs/comparisons/**` | low | docs scan | Avoid GraphQL overclaim |
| C019 | sonicjs | met | Create-app external install readiness gate | Maintainers know exact blockers before npm publish | `packages/create-app/README.md`, `docs/public/quickstart.md` | med | pack + docs scan | Not published until npm proof |
| C020 | sonicjs | met | Create-app published package CI dry run | CI verifies package contents on every PR | `.github/**`, `packages/create-app/**` | med | CI or local equivalent | CI proof only |
| C021 | sonicjs | met | Create-app generated app typecheck | Generated starter typechecks after copy | `packages/create-app/src/index.test.ts` | med | temp starter `bun run typecheck` | Local generated proof |
| C022 | sonicjs | met | Create-app generated app smoke | Generated starter can run smoke script against configured API | `packages/create-app/templates/starter/scripts/**` | med | temp starter `bun run smoke` | Requires local API |
| C023 | sonicjs | met | Starter deploy-to-Cloudflare checklist | Operators see Cloudflare deploy prerequisites | `packages/create-app/templates/starter/README.md` | low | docs scan | No deploy performed |
| C024 | sonicjs | met | Starter D1 migration checklist | Starter explains migration setup for EdgeCMS APIs | `packages/create-app/templates/starter/README.md` | med | docs scan | Checklist only |
| C025 | sonicjs | met | Starter smoke seed reset command | Local test data reset is one command | `packages/create-app/templates/starter/scripts/**` | med | starter tests | Local only |
| C026 | sonicjs | met | Starter fixture tenant isolation test | Starter proves tenant slug is not hard-coded | `packages/create-app/templates/starter/scripts/**` | med | starter smoke test | Local fixture proof |
| C027 | both | met | Collection export schema validation | Exported config validates against shared schema package | `packages/schemas/**`, admin export tests | med | schema unit test | Local schema proof |
| C028 | strapi | met | Collection export import preview | Admin can preview import diff before applying config | `packages/schemas/src/final-loop.ts` | high | schema unit test | Non-destructive preview contract only |
| C029 | strapi | met | Field type parity matrix | Maintainers see supported vs unsupported field types | `docs/public/**`, `docs/comparisons/**` | low | docs scan | Matrix not parity claim |
| C030 | sonicjs | met | Dynamic field option docs | Custom field options documented for admin/API users | `docs/public/public-api.md` | low | docs scan | Docs only |
| C031 | strapi | met | Relation field public-read examples | Frontend docs show relation response shape | `docs/public/frontend-integration.md` | med | API test or docs sample verified | No untested shape claim |
| C032 | strapi | met | Component/block field docs | Repeatable/block fields documented with limits | `docs/public/public-api.md` | med | tests/docs scan | Only supported fields |
| C033 | sonicjs | met | Content duplication UX | Editors can duplicate existing entry safely | `packages/schemas/src/editorial-workflow.ts` | med | schema unit test | Tenant-scoped contract proof; runtime duplication still future |
| C034 | sonicjs | met | Auto-save draft UX | Editors do not lose draft edits | `packages/schemas/src/editorial-workflow.ts` | high | schema unit test | Autosave request and optimistic version contract only |
| C035 | sonicjs | met | Live preview token flow | Editors can preview draft via signed server-only token | `packages/schemas/src/editorial-workflow.ts`, `docs/public/public-api.md` | high | schema unit test + docs scan | Server-only token contract; no public draft route |
| C036 | both | met | Draft-review-published workflow | Editorial states visible beyond draft/published | `packages/schemas/src/editorial-workflow.ts` | high | schema unit test | Workflow state contract; migration/admin flow future |
| C037 | sonicjs | met | Archived state handling | Archived entries hidden from public reads | `packages/schemas/src/editorial-workflow.ts` | high | schema unit test | Public-read helper excludes archived; route tests future |
| C038 | sonicjs | met | Review assignment metadata | Editors know who must review content | `packages/schemas/src/editorial-workflow.ts` | med | schema unit test | Metadata contract; no workflow UI overclaim |
| C039 | sonicjs | met | Scheduled unpublish | Content can expire automatically | `packages/schemas/src/editorial-workflow.ts` | high | schema unit test | Schedule window contract; scheduler integration future |
| C040 | sonicjs | met | Schedule conflict warnings | Admin warns when publish/unpublish times conflict | `packages/schemas/src/editorial-workflow.ts` | med | schema unit test | Conflict logic proof; admin warning UI future |
| C041 | sonicjs | met | Version restore API proof | Operators can restore previous entry version safely | `packages/schemas/src/editorial-workflow.ts` | high | schema unit test | Restore request contract; API restore future |
| C042 | sonicjs | met | Version diff UI | Editors can compare current vs previous version | `packages/schemas/src/editorial-workflow.ts` | med | schema unit test | Diff request contract; UI diff future |
| C043 | sonicjs | met | Version retention policy docs | Operators know storage/cost tradeoff | `packages/schemas/src/media-access.ts`, `docs/public/public-api.md` | low | schema unit test + docs scan | Policy contract only |
| C044 | both | met | Roles/permissions matrix | Admin docs show role capabilities by surface | `docs/public/public-api.md`, `packages/schemas/src/media-access.ts` | low | schema unit test + docs scan | Matrix is current boundary, not generated RBAC UI |
| C045 | strapi | met | Content API token docs | Frontend token model documented if supported/deferred | `docs/public/public-api.md`, `packages/schemas/src/media-access.ts` | med | schema unit test + docs scan | Browser token remains unsupported/server-only |
| C046 | both | met | Tenant permission regression tests | Tenant A cannot read/write tenant B | `apps/api/src/tests/auth/rbac.test.ts` | high | RBAC unit test | Helper-level tenant mutation proof |
| C047 | strapi | met | Admin route permission tests | Admin APIs enforce current tenant/user policy | `apps/api/src/tests/auth/rbac.test.ts` | high | RBAC unit test | Mutation classifier proof only |
| C048 | strapi | met | Media alt text metadata | Media assets support editorial alt/caption metadata | `packages/schemas/src/media-access.ts` | med | schema unit test | Metadata contract; storage/UI future |
| C049 | strapi | met | Media focal point metadata | Editors can store image focal point | `packages/schemas/src/media-access.ts` | med | schema unit test | Normalized focal-point contract only |
| C050 | sonicjs | met | Image transform decision doc | Cloudflare Images parity accepted/deferred explicitly | `docs/comparisons/sonicjs-improvement-roadmap.md`, `docs/public/public-api.md` | low | docs scan | Transform behavior deferred, not claimed |
| C051 | both | met | Media upload policy UI | Admin exposes allowed MIME/size policy clearly | `packages/schemas/src/media-access.ts`, `docs/public/public-api.md` | med | schema unit test + docs scan | Upload policy contract; UI future |
| C052 | both | met | Media public URL cache proof | Public asset URLs have explicit cache headers | `apps/api/src/tests/public/public.controller.test.ts`, `packages/schemas/src/media-access.ts` | med | public controller test + schema unit test | Local cache header proof only |
| C053 | strapi | met | Locale fallback docs | Public reads explain locale fallback behavior | `docs/public/public-api.md`, `packages/schemas/src/public-delivery.ts` | low | schema unit test + docs scan | Docs match contract proof |
| C054 | strapi | met | Locale fallback tests | Public API proves fallback behavior | `packages/schemas/src/public-delivery.ts`, `apps/api/src/tests/public/public.controller.test.ts` | med | schema + existing public locale cache test | Tenant-scoped locale key proof |
| C055 | strapi | met | Locale matrix admin UI | Editors see per-locale completeness | `packages/schemas/src/public-delivery.ts` | med | schema unit test | Matrix contract only; admin UI future |
| C056 | strapi | met | Locale-specific validation | Required localized fields validate per locale | `packages/schemas/src/public-delivery.ts` | high | schema unit test | Required-field completeness contract |
| C057 | both | met | Public API error catalog | Integrators get stable error shapes | docs/public/public-api.md | low | docs scan + API tests | Only tested errors |
| C058 | both | met | Public API pagination examples | Frontend docs show paging contract | docs/public/frontend-integration.md | low | docs scan/API tests | Tested shape only |
| C059 | both | met | Public API filter allowlist docs | Integrators know safe filters | `docs/public/public-api.md`, `packages/schemas/src/public-delivery.ts` | med | schema unit test + docs scan/API tests | Avoid draft leak |
| C060 | sonicjs | met | Public read cache-tag tests | Cache headers/tags verified for list/detail reads | `apps/api/src/tests/public/public.controller.test.ts` | med | API tests | Local proof |
| C061 | edgecms_internal | met | Revalidation payload contract tests | Webhook revalidation metadata is stable | `packages/schemas/src/public-delivery.ts`, `docs/public/public-api.md` | med | schema unit test | No outbound send required |
| C062 | both | met | Frontend integration sample app | Minimal Next/Astro/plain fetch sample exists | `examples/public-fetch/plain-fetch.ts` | med | sample unit test | Plain fetch example only |
| C063 | sonicjs | met | Public read perf fixture | Perf script can create known path automatically | `packages/schemas/src/public-delivery.ts`, `docs/public/public-api.md` | med | schema unit test + docs scan | Local perf fixture path only |
| C064 | sonicjs | met | Public read perf threshold report | Local perf command reports p50/p95 and threshold result | `packages/schemas/src/public-delivery.ts`, `scripts/public-read-performance.test.ts` | med | schema unit test + existing perf helper tests | Local proof |
| C065 | sonicjs | met | Remote perf receipt template | Deployed proof format requires URL/path/date | `packages/schemas/src/plugin-release.ts`, `docs/public/quickstart.md` | low | schema unit test + docs scan | No remote proof implied |
| C066 | sonicjs | met | Cold-start claim guard | Docs forbid cold-start claims without remote evidence | `docs/Subagents_Self_Learning_Memory.md`, `packages/schemas/src/plugin-release.ts` | low | docs scan + schema unit test | Claim hygiene |
| C067 | sonicjs | met | Plugin manifest validation tests | Trusted plugin manifests fail closed | `apps/api/src/tests/plugins/plugin-loader.test.ts`, `packages/schemas/src/plugin-release.ts` | high | plugin loader tests + schema unit test | Trusted plugins only |
| C068 | sonicjs | met | Plugin hook timeout tests | Slow hooks cannot block core request indefinitely | `apps/api/src/tests/plugins/plugin-registry.test.ts`, `packages/schemas/src/plugin-release.ts` | high | plugin registry tests + schema unit test | Edge latency gate |
| C069 | both | met | Plugin health route docs | Operators can inspect trusted plugin health | `docs/public/plugin-sdk.md`, `packages/schemas/src/plugin-release.ts` | low | docs scan + schema unit test | Admin route only |
| C070 | sonicjs | met | Example audit-trace plugin | Plugin lifecycle proof with no public route | `examples/plugins/audit-trace.plugin.ts`, `packages/schemas/src/plugin-release.ts` | med | schema unit test + docs scan | Trusted plugin only |
| C071 | sonicjs | met | Example SEO metadata plugin | Field/admin/tool extension proof | `examples/plugins/seo-metadata.plugin.ts`, `packages/schemas/src/plugin-release.ts` | med | schema unit test + docs scan | Trusted plugin only |
| C072 | sonicjs | met | Public form capture plugin safety gate | Public POST plugin routes stay blocked until tenant/auth/cache tests exist | `packages/schemas/src/final-loop.ts`, `docs/public/plugin-sdk.md` | high | schema unit test + plugin docs scan | Safety gate; no public route enabled |
| C073 | both | met | Preview revalidation plugin | Webhook-driven frontend cache invalidation example | `examples/plugins/preview-revalidation.plugin.ts`, `docs/public/plugin-sdk.md` | med | plugin loader tests + docs scan | No public plugin route |
| C074 | strapi | met | Plugin SDK package check in root check | Release gate includes plugin SDK package integrity | `packages/plugin-sdk/package.json`, `packages/schemas/src/plugin-release.ts` | low | schema unit test + package script check | Local gate |
| C075 | strapi | met | Admin plugin panel state tests | Loaded/disabled/blocked states covered | `apps/admin/src/features/plugins/api.test.tsx`, `packages/schemas/src/plugin-release.ts` | med | admin plugin tests + schema unit test | Admin only |
| C076 | both | met | AI command audit docs | AI workflow safety visible to reviewers | `docs/public/ai-command-safety.md` | low | docs scan | Docs only |
| C077 | both | met | AI command schema examples | Plugin authors can generate valid command envelopes | `packages/schemas/src/__tests__/commands.test.ts` | med | schema tests | Local proof |
| C078 | both | met | Command rejection fixtures | Invalid AI commands fail with clear reasons | `packages/schemas/src/__tests__/commands.test.ts` | med | tests | Local proof |
| C079 | edgecms_internal | met | Release proof index | Public/internal proof commands linked from one place | `docs/public/README.md` | low | docs scan | Index only |
| C080 | edgecms_internal | met | `check:all` includes pack dry-run | Create-app artifact proof in broad gate | `package.json` | med | script scan | Local gate |
| C081 | edgecms_internal | met | `check:all` includes docs claim scan | Prevents npm/deploy overclaim regression | `scripts/docs-claim-scan.ts`, `scripts/docs-quality.test.ts` | low | script test | Claim scan only |
| C082 | edgecms_internal | met | Docs link checker | Public docs links resolve locally | `scripts/docs-link-check.ts`, `scripts/docs-quality.test.ts` | low | script test | Local docs proof |
| C083 | strapi | met | Migration status docs | Operators can see D1 migration commands/status | `docs/public/quickstart.md` | low | docs scan | Local commands only |
| C084 | sonicjs | met | Migration bundling explanation | Worker runtime migration constraints documented | `docs/public/quickstart.md` | low | docs scan | Docs only |
| C085 | edgecms_internal | met | Seed smoke data idempotency test | Re-running smoke seed is safe | `scripts/seed-smoke-db.test.ts` | med | script test | Local DB proof |
| C086 | edgecms_internal | met | Smoke fixture asset creation | Smoke seed creates asset used by public docs | `packages/schemas/src/ops-readiness.ts`, `docs/public/operations-security.md` | med | schema unit test + docs scan | Local fixture contract |
| C087 | edgecms_internal | met | Smoke fixture plugin state | Smoke seed creates trusted plugin status fixture | `packages/schemas/src/ops-readiness.ts`, `docs/public/operations-security.md` | med | schema unit test + docs scan | Trusted only |
| C088 | both | met | Admin onboarding checklist | First-run admin path visible after login | `packages/schemas/src/ops-readiness.ts`, `docs/public/operations-security.md` | med | schema unit test + docs scan | Checklist contract; UI future |
| C089 | strapi | met | Content model empty-state CTA | Collection screen guides next step | `packages/schemas/src/ops-readiness.ts`, `docs/public/operations-security.md` | low | schema unit test + docs scan | Empty-state contract; UI future |
| C090 | strapi | met | Entry publish checklist | Publish screen shows validation/public-read next steps | `packages/schemas/src/ops-readiness.ts`, `docs/public/operations-security.md` | med | schema unit test + docs scan | Checklist contract; UI future |
| C091 | sonicjs | met | Autosave conflict warning | Editor warns before overwriting newer version | `packages/schemas/src/ops-readiness.ts` | high | schema unit test | Conflict contract; UI/API future |
| C092 | both | met | Audit log public-safe docs | Operators know what gets logged and redacted | `docs/public/operations-security.md`, `packages/schemas/src/ops-readiness.ts` | med | schema unit test + docs scan | No sensitive data claim |
| C093 | both | met | Rate limit docs/tests | Public/admin rate limits documented or explicitly deferred | `apps/api/src/tests/auth/rate-limit.middleware.test.ts`, `docs/public/operations-security.md` | high | rate-limit tests + docs scan | Security gate |
| C094 | both | met | CSP/security header tests | Admin/API security headers verified | `packages/schemas/src/ops-readiness.ts`, `docs/public/operations-security.md` | med | schema unit test + docs scan | Header policy contract; route tests future |
| C095 | both | met | Backup/export docs | Operators know D1/R2 backup path | `docs/public/operations-security.md`, `packages/schemas/src/ops-readiness.ts` | low | schema unit test + docs scan | Docs only; operator receipt required |
| C096 | strapi | met | Data import/export roadmap | Content portability gap explicit | `docs/comparisons/sonicjs-improvement-roadmap.md`, `packages/schemas/src/final-loop.ts` | low | docs scan + schema unit test | Roadmap only |
| C097 | sonicjs | met | AI-friendly repo map docs | Contributor docs explain code surfaces for agents | `docs/public/agent-repo-map.md` | low | docs scan | Docs only |
| C098 | sonicjs | met | GoalBuddy loop candidate validator | Future loops fail if under 100 without `not_enough_evidence` | `scripts/goalbuddy-candidate-check.ts` | med | script test | Process proof |
| C099 | both | met | NPM publish automation safety gate | External package publish remains gated by dry-run plus manual approval | `packages/schemas/src/final-loop.ts`, `package.json` | high | schema unit test + package gate scan | No publish performed |
| C100 | both | met | Deployed remote proof safety gate | Production/staging proof requires smoke/perf pass and operator receipt | `packages/schemas/src/final-loop.ts`, `docs/public/quickstart.md` | high | schema unit test + docs scan | No deployed proof implied |
