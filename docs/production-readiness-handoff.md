# EdgeCMS production readiness handoff

Run the following four workstreams with GPT-6.2 Sol at Ultra reasoning effort. Three agents own implementation lanes and the coordinator owns release engineering and final verification. The candidate is the root EdgeCMS checkout, starting at `309efd6` plus the existing working-tree changes. The nested `edgecms-public` and `edgecms-saas` directories are separate repositories. Production evidence must identify which repository owns the Worker and which candidate revision it serves.

Preserve existing work in the shared checkout. Within each lane, start with a concrete customer failure hypothesis, confirm it through the normal entry point, and make the smallest fix that addresses a release-relevant failure. For risky fixes, capture the hypothesis and a failing regression check before making the fix. Report unresolved findings first, with severity, file and route or function, and evidence. Include changed files, commands and results, live checks, documentation, and remaining risks. Use local test data for writes. Coordinate shared file changes through the release lead.

## Release decision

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
| Admin regression and visual coverage | `bun run smoke:e2e:full` passed 25 checks. `bun run test:e2e:visual` passed 12 views. The customer journey in `apps/admin/e2e/live-persisted.spec.ts` now uses real browser controls and an independent anonymous API context. |
| Public delivery and cache | 432 focused checks passed. Wrangler with local D1, KV and R2 verified two-tenant locale isolation, cache hits, fallback behavior, publish updates, unpublish, and media bytes and content type. |
| Background delivery | `bun run --filter edgecms-api test:real` passed 34 checks. A local Workerd run with a simulated receiver verified signed delivery, retry after a `503`, dead-letter redrive, and duplicate suppression with no second receiver call. |
| Release gates | `bun run check:release`, `bun run check:docs`, `actionlint`, and `git diff --check` passed. The D1 recovery bookmark command was verified read-only against the configured production database. |

Before shipping to a matching environment, verify the shared public CDN cache or purge older public responses if a CDN cache rule is active. Check the Cloudflare dead-letter queue configuration and monitoring. The deployment and operations runbooks describe recovery and redrive. [Deployment runbook](./deployment-runbook.md) [Operations guide](./operations-guide.md)
