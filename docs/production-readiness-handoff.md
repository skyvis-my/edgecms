# EdgeCMS production readiness handoff

Run the following four workstreams with GPT-6.2 Sol at Ultra reasoning effort. Three agents own implementation lanes and the coordinator owns release engineering and final verification. The candidate is the root EdgeCMS checkout, starting at `309efd6` plus the existing working-tree changes. The nested `edgecms-public` and `edgecms-saas` directories are separate repositories. Production evidence must identify which repository owns the Worker and which candidate revision it serves.

Preserve existing work in the shared checkout. Within each lane, start with a concrete customer failure hypothesis, confirm it through the normal entry point, and make the smallest fix that addresses a release-relevant failure. For risky fixes, capture the hypothesis and a failing regression check before making the fix. Report unresolved findings first, with severity, file and route or function, and evidence. Include changed files, commands and results, live checks, documentation, and remaining risks. Use local test data for writes. Coordinate shared file changes through the release lead.

## Release decision

### Hosted deployment follow-through

The hosted release targets `skyvis-my/edgecms-saas` on the Cheongnanfeng Cloudflare account. The release worktree deployed revision `9327bfe7f37966b77195f4846a2e047271d90e13` to staging as Worker version `54574e96-ff3c-4f6f-b8f3-3cac2e6cdae5`. The live Worker reported that revision, Chromium loaded sign-in with zero page errors, readiness returned HTTP 200, and staging D1 showed no pending migrations. [Staging sign-in](https://edgecms-api-staging.cheongnanfeng.workers.dev/sign-in)

Production preflight passed against the exact staged revision and recorded a Time Travel bookmark and the previous Worker version. The approved rollout applied both additive migrations and deployed the same Git revision as Worker version `e75d35fa-6ec5-4b89-8039-8574268a2684`. Production readiness returned HTTP 200, D1 reports zero pending migrations, and Chromium reached first-operator onboarding with zero page errors. [Current production health](https://edgecms-api-production.cheongnanfeng.workers.dev/api/health)

The standing release preference is automatic production promotion after a qualifying main push passes staging and production preflight. The hosted PR contains the workflow and records that preference. GitHub-hosted Actions still cannot start because of billing, and the staging and production environment secrets are missing. [Hosted release PR](https://github.com/skyvis-my/edgecms-saas/pull/170) [GitHub CI annotation](https://github.com/skyvis-my/edgecms-saas/actions/runs/46463942902)

### Original root candidate decision

**No-go for the configured live targets.** The root checkout builds EdgeCMS `0.1.0`. The configured staging and production Workers report `0.2.0`, and read-only D1 queries found applied migrations absent from the root candidate in both environments. The active Alpha Red Worker version also matches the SaaS release receipt. The root checkout's `origin` currently returns GitHub HTTP 404. A release needs the intended GitHub repository and its matching Cloudflare Worker and D1 bindings before verifying staging or approving deployment.

The Alpha Red production endpoint reported healthy dependencies. A read-only browser check reached the signup page, and `/api/bootstrap/status` confirmed that the deployment still needs onboarding. The live check did not establish an authenticated customer journey. No remote writes or deployment were performed during this run.

The release workflow now checks the migration ledger before applying migrations, records a Cloudflare Time Travel recovery bookmark, and requires production to report healthy status and the expected release version. The migration preview rejected the actual staging and production ledgers collected during this run.

## 1. Administrator and editor workflows

- **Goal** — Verify that a customer can sign in, open a tenant and collection, create and publish content, and upload media through the admin app. Confirm that denied or failed operations surface actionable errors.
- **Own** `apps/admin` and its Playwright coverage. Use local Wrangler for the persisted customer journey and coordinate backend issues with the relevant lane.
- **Verify** with admin typecheck, focused unit and Playwright checks, and a persisted browser run that asserts publish, anonymous delivery, and media upload. Record any step that could only be tested with fixtures.
- **Risks** include stale browser state, false success after a failed write, and confusing user-facing failures.

## 2. Public delivery and caching

- **Goal** — Verify that customers receive the correct published content and media across locales, tenant scopes, updates, and unpublishes. Preserve response contracts and bound cache invalidation work.
- **Own** `apps/api/src/public`, `apps/api/src/cache`, the related public delivery tests, and public API documentation. Coordinate other modules with the lead.
- **Verify** via focused Bun tests and an actual public route or worker-backed check. Prioritize regression hypotheses around locale-specific cache entries, invalidation, and media fallbacks.
- **Risks** include incorrect locale, stale content, and cross-tenant cache reuse. Keep security validation defensive and limited to authorization and correctness assertions.

## 3. Webhooks and background reliability

- **Goal** — Verify that publish events reach configured webhooks and that retry, dead-letter recovery, queue bounds, and retention behave predictably.
- **Own** `apps/api/src/webhooks`, `apps/api/src/tests/webhooks`, and related focused tests. Coordinate scheduler, migration, or deployment changes with the lead.
- **Verify** via focused Bun tests, the real D1 and queue smoke where available, and tests for recoverable failures and duplicate delivery. Use a local or simulated receiver.
- **Risks** include lost events, duplicate deliveries, queue size limits, and cleanup that removes undelivered work. Keep security validation defensive.

## 4. Release engineering and production verification

- **Goal** — Produce a shippable candidate with reproducible checks, a verified release target, and clear rollback and customer smoke evidence.
- **Own** root quality gates, CI and deploy workflows, release scripts, and operational documentation. Run the merged candidate through the release checks, build, and browser verification. Check D1 migration status and Worker version through the documented release path when the target is established.
- **Release gates** — Resolve all High findings. Establish repository and environment ownership, pass staging validation, and honor the production approval and migration gates. After any deploy, verify the running revision and its customer-visible behavior. Record a no-go and the exact blocker if any release gate fails.
- **Risks** include deploying the wrong repository to the active Worker, failing to detect degraded dependencies, and exposing customer data through backup artifacts.

## Verification record

| Area | Evidence |
| --- | --- |
| Administrator and editor | `bun run smoke:e2e:local-live -- --live-persisted` passed proxy health and both role journeys through Chromium and the built Worker. The administrator saved a private draft, published it, and uploaded and retrieved media. The editor signed in from home and a tenant deep link, opened an assigned workspace, published content, and confirmed anonymous delivery. `bun run smoke:e2e:full` passed 25 checks and `bun run test:e2e:visual` passed 12 views. |
| Public delivery and cache | 432 focused checks passed. Wrangler with local D1, KV and R2 verified two-tenant locale isolation, cache hits, fallback behavior, publish updates, unpublish, and media bytes and content type. |
| Background delivery | `bun run --filter edgecms-api test:real` passed 34 checks. A local Workerd run with a simulated receiver verified signed delivery, retry after a `503`, dead-letter redrive, and duplicate suppression with no second receiver call. |
| Release gates | The original program pass ran `bun run check:all` (4,308 tests then), `bun run check:coverage`, `bun run check:release`, `bun run build`, `actionlint`, and `git diff --check`. The rounds 8-10 landing re-ran them on the merged tree: `check:all` exit 0 with **5,415 tests and 0 failures** (api 3,825, admin 1,093, scripts 229, schemas 92, create-app 22, runtime 4, plugin-sdk 5, client 145), merge-marker gate GO over 1,304 files, docs claim and link scans passed, lint 83 warnings / 0 errors; `check:coverage` exit 0 (api 90.91% lines / 92.26% functions, admin 84.48% / 75.5%) against unchanged floors; `check:release` exit 0, `bun run build` exit 0 and `git diff --check` clean. `wrangler deploy --env production --dry-run` completed without deploying. The D1 recovery bookmark command was verified read-only against the configured production database. `check:release` ran real `cf deploy --mode staging/production --dry-run` resolutions (no skip flag) and emitted one WARN per environment: the resolved artifact carries no PublishScheduler lifecycle export, which is fine for the already-provisioned namespaces and required only for a brand-new environment. |

### Change locations

- The admin journey and role-based workspace navigation are in `apps/admin/e2e`, `apps/admin/src/features/entries`, and `apps/admin/src/features/tenants`. Session forwarding and the workspace membership route are in `apps/api/src/app.ts`, `apps/api/src/auth`, and `apps/api/src/tenants`.
- Public delivery, relation visibility, and cache changes are in `apps/api/src/public`, `apps/api/src/cache`, and `apps/api/src/relations`.
- Webhook dispatch, retry, redrive, and retention are in `apps/api/src/webhooks`, `apps/api/src/commands/engine.ts`, and `apps/api/src/main.ts`.
- Release and smoke controls are in `.github/workflows`, `apps/api/wrangler.toml`, and `scripts`. The deployment and operations runbooks describe recovery and redrive.

The Worker built at 3.01 MiB and triggered its 3 MiB warning. The local smoke used simulated Cloudflare bindings. Hosted Vectorize remains unverified. The coverage gate measured 90.91% lines and 92.26% functions for the API and 84.48% lines and 75.5% functions for the admin app, against unchanged floors. Bun emitted no branch counters.

Before shipping to a matching environment, verify the shared public CDN cache or purge older public responses if a CDN cache rule is active. Check the Cloudflare dead-letter queue configuration and monitoring. [Deployment runbook](./deployment-runbook.md) [Operations guide](./operations-guide.md)

## Ten-round remediation outcome

Ten read-only discovery fleets ran against this checkout, each followed by a root synthesis pass that re-verified every reported claim against current code before any edit lane was dispatched, then disjoint-write-set editing lanes, a root landing of cross-lane items, and the full gate suite. Rounds 1 through 7 are in history (`3e8b1f3`, `e537add`, `85a88c4`, `309efd6`, `1c50eec`, `e0dcebe`, `7a11118`, `16e04a5`). Rounds 8, 9 and 10 were verified lane by lane but never committed, so they land together in the round-10 commit.

The program's central rule, applied to every finding: **a failure to do the work must never be indistinguishable from having nothing to do.** Most of the High findings were that convergence, each in its most expensive available direction — stale published content served after an unpublish, R2 objects billed and retained after deletion, a cron pass logging success while owing work, an outage asserting that an instance was empty.

### What changed

- **Purge correctness and tenancy.** `invalidateByTags` accepts a tenant scope and now receives one from the command engine, publishing effects, collection update, versioning rollback and tenant reclamation, so one tenant's write stops evicting another tenant's hot snapshots. The predicate is `OR(eq(cache_tags.tenant_id, scope), IS NULL)` by construction: a strict equality would drop the NULL rows that the 0033 backfill leaves behind and convert an over-purge into an under-purge. The purge-index read is bounded and *reports* overflow, and consumers that previously read only `invalidatedKeys.length` now surface incomplete purges.
- **Asset lifecycle and billing.** `gcSoftDeleted` returned before the only `r2_gc_outbox` drain site, so a tenant in the normal steady state (no stale soft-deleted rows) never replayed its owed deletes. A `claimPending` outage returned the identical shape of an idle queue. Both are fixed, and the asset-GC cron now fails loudly instead of logging `cron_sweep_ok`.
- **Release gates.** `check:release` rejects a `cf` artifact built for a different environment, which had let one environment's snapshot satisfy another's check; it now also runs an offline scan for committed credentials over every git-tracked file, failing closed whenever the tracked list cannot be enumerated and masking any value it reports; `check:no-axios` is wired into `check:all` (the rule existed and gated nothing); the `apps/api` deploy scripts build the admin SPA first so a deploy cannot ship a stale `dist`.
- **Behavioral corrections.** `/api/bootstrap/status` returns 503 and makes no onboarding claim when the probe cannot run; the tenant middleware and admin users route no longer reflect caller-supplied slugs, while deliberately keeping the 404/403 status split the invite flow depends on; the starter template no longer imports an unpublished workspace package, and its whole-document sanitizer call became per-value sanitization at the interpolation site — the shell had been stripping its own `<style>` and `<meta>` while protecting nothing.
- **Documentation.** The operations guide gained an alertable-events table so the new inconclusive and truncated signals are actionable, and the 0033 rollback section was corrected and pinned against regression.

### Residuals by severity

- **High, needs an owner decision (not code):** the fourteen items in the owner-gated register (`OG-A`…`OG-N`), of which `OG-I` (snapshot reconciliation blocking `db:generate`) was closed on 2026-12-11 — bridge `0038_snapshot.json` installed and the `0006`/`0033` duplicate sets frozen allowlisted, guard exits 0 — and `OG-L` was closed by documentation on 2026-12-01. `OG-E` and `OG-M` are one hazard seen from two sides: the webhook dead-letter queue is written but never consumed, and it is attached only in the configuration `cf` does not read. Sign-out not bumping `rv` belongs here rather than in the next group: `apps/api/src/auth/rbac.ts` records that `bumpGlobalAuthRevision` has both its mint and check sides wired with no caller because no in-app route writes `user.role`, and that activating the fence at sign-out would over-revoke the same user's other devices.
- **Medium, reachable without new infrastructure:** no reconciliation sweep exists for asset vectors, so orphaned and stale index entries are permanent rather than eventually corrected; offline mutation replay still has no idempotency key.
- **Lower:** `processed_commands.command_id` is never nulled and `schedule_intents` is unbounded; the Durable Object cleanup queue is unbounded with a sequential `saveQueue`; the queue consumer aborts a batch on a single poison message; coverage breadth in `scripts/**` and `packages/**` is thin, and no real performance gate boots a Worker.

### Release decision

Unchanged from the decision above and not re-tested by this program: **no-go for the configured live targets.** Rounds 1–10 changed this checkout's code and gates. No deployment was performed and nothing was pushed.
