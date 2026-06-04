# E2E Smoke Script Adversarial Hypotheses

## Scope

Target files:

- `scripts/smoke-e2e.ts`
- `apps/admin/e2e/prd-smoke.spec.ts`
- `apps/admin/e2e/live-api.integration.spec.ts`
- `.github/workflows/ci.yml`
- `.github/workflows/deploy-staging.yml`
- `.github/workflows/deploy-production.yml`
- `docs/deployment-runbook.md`

Out of scope:

- Runtime API behavior
- Admin feature behavior
- Cloudflare resource IDs, runtime secrets, and deploy order beyond smoke command wiring

## Hypotheses

1. If remote smoke only runs mocked PRD specs, deployed backend breakage can be missed.
   - Check: runner performs live `/api/health` before remote PRD smoke.
   - Evidence: `bun run smoke:e2e:staging` returned health `200 ok` and passed PRD smoke.

2. If local-live starts servers in both runner and Playwright config, port conflicts can hide real failures.
   - Check: runner passes `BASE_URL=http://127.0.0.1:4173` for local-live Playwright, disabling Playwright `webServer`.
   - Evidence: `bun run smoke:e2e:local-live` passed with wrapper-owned Vite and Wrangler processes.

3. If smoke specs do not fail on page and console errors, visible test assertions can pass while app runtime errors occur.
   - Check: `smoke-guards.ts` fails smoke specs on page errors, console errors, and visible 500/503 pages.
   - Evidence: first local run caught sync mock and EventSource errors; route matching was fixed before final passing run.

4. If the PRD smoke only covers entry CRUD, regressions in other CMS control-plane surfaces can ship.
   - Check: PRD smoke now covers tenant switching, collection list + singleton definitions, entry create/delete, media listing, offline media queue replay, tenant users, webhooks, tenant-scoped request routing, not-found route survival, and publishing schedule visibility.
   - Evidence: `cd apps/admin && bunx playwright test e2e/prd-smoke.spec.ts` passed 8 tests.

5. If smoke expands into every edge case, it becomes too slow and brittle for deploy gating.
   - Check: default smoke validates core happy paths plus representative edge states; exhaustive edge cases remain in focused unit tests and optional full E2E.
   - Evidence: default PRD smoke stays under 10 seconds when run directly.

6. If the smoke runner has no unit coverage, mode parsing and remote URL edge cases can regress without launching Playwright.
   - Check: `scripts/smoke-e2e.test.ts` covers default local mode, inline/separated flags, `BASE_URL` fallback, missing remote URL failure, unsupported mode failure, command summary formatting, and Worker health status allowlist.
   - Evidence: `bun run test:scripts` passed 12 tests across release-readiness and smoke-runner script tests.

## Verdict

No High severity blocker remains for script-driven smoke gate rollout.

Residual risks:

- Remote PRD smoke still mocks API CRUD. Full persisted CRUD against staging/production needs seeded tenant/user and cleanup rules before it is safe.
- Collection edit route currently renders a 500 page under Playwright when visited directly; the expanded smoke exposed this but keeps collection validation to list + singleton until that app bug is fixed.
- `bun run smoke:e2e:local` is currently blocked before Playwright by unrelated dirty JSX errors in `apps/admin/src/features/dashboard/dashboard-page.tsx`.
