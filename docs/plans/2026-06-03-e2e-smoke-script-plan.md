# E2E Smoke Script Plan

## Goal

Create one script-driven smoke workflow that verifies EdgeCMS core locally before deployment and against a deployed URL after deployment.

The script must be usable by agents, GitHub Actions, and humans without remembering multiple Playwright commands.

## Scope

Allowed areas:

- `scripts/` for the smoke runner.
- `package.json` scripts for stable command entrypoints.
- `apps/admin/e2e/` only if existing smoke specs need small locator or tagging fixes.
- `.github/workflows/` only to call the new script after it exists.
- `docs/deployment-runbook.md` for run instructions.

Do not touch:

- Runtime API implementation.
- Admin feature behavior.
- Cloudflare resource IDs or runtime secrets.
- Production deploy workflow behavior beyond swapping direct smoke commands to the new script.

## Proposed Script

Add `scripts/smoke-e2e.ts`.

Modes:

| Mode | Command | Purpose |
|---|---|---|
| Local mocked smoke | `bun run smoke:e2e:local` | Starts local admin dev server and runs fast PRD smoke with mocked API. Must pass before deploy. |
| Local live API smoke | `bun run smoke:e2e:local-live` | Starts local admin + local Wrangler API and checks frontend proxy + API health. Use before backend/API deploy-risk changes. |
| Remote staging smoke | `bun run smoke:e2e:staging` | Runs smoke against `https://edgecms-api-staging.alphareds.workers.dev`. Use after staging deploy. |
| Remote production smoke | `bun run smoke:e2e:production` | Runs smoke against `https://edgecms-api-production.alphareds.workers.dev`. Use after production deploy. |
| Custom URL smoke | `BASE_URL=https://... bun run smoke:e2e:remote` | Runs same remote smoke against any deployed preview/custom URL. |

## Script Behavior

The script should:

1. Resolve target mode and base URL.
2. Ensure Playwright Chromium is available, with `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` support for local macOS Chrome.
3. Run static preflight:
   - `bun run check:merge-markers`
   - `bun run --filter edgecms-admin typecheck`
   - `bun run --filter edgecms-admin build`
4. Run API preflight when mode is `local-live`:
   - `bun run --filter edgecms-api typecheck`
   - local Wrangler health check through `/api/health`
5. Run Playwright specs:
   - `apps/admin/e2e/prd-smoke.spec.ts` for CMS core workflows.
   - `apps/admin/e2e/live-api.integration.spec.ts` for live API connectivity when API is in scope.
6. Fail on:
   - Playwright page errors.
   - console errors, except explicit allowlisted browser/platform noise.
   - visible app error pages: `Oops! Something went wrong`, `500`, `503`.
   - non-2xx `/api/health`.
7. Print a compact JSON summary:
   - mode
   - baseURL
   - commands run
   - pass/fail
   - failed spec names
   - health status
   - artifact paths for trace/screenshots when failed

## Existing E2E Coverage To Reuse

`apps/admin/e2e/prd-smoke.spec.ts` already covers:

- Tenant switch updates route to tenant workspace.
- Entries CRUD flow: create and delete.
- Offline queue replay processes pending media task.
- Scheduled publish visibility shows scheduled entries.

`apps/admin/e2e/live-api.integration.spec.ts` already covers:

- Live API health reachable through frontend proxy.

`apps/admin/e2e/comprehensive-e2e.spec.ts` can be optional full smoke, not default deploy gate, because it is broader and slower:

- Unauthenticated redirect.
- Tenant workspace navigation.
- Collection list and singleton listing.
- Entry list/create/detail.
- Schedule/publish page availability.
- Media page.
- 404 and API error UI.
- Tenant header propagation.
- Desktop/mobile layout sanity.

## Package Scripts

Add root scripts:

```json
{
  "smoke:e2e:local": "bun scripts/smoke-e2e.ts --mode local",
  "smoke:e2e:local-live": "bun scripts/smoke-e2e.ts --mode local-live",
  "smoke:e2e:remote": "bun scripts/smoke-e2e.ts --mode remote",
  "smoke:e2e:staging": "bun scripts/smoke-e2e.ts --mode remote --base-url https://edgecms-api-staging.alphareds.workers.dev",
  "smoke:e2e:production": "bun scripts/smoke-e2e.ts --mode remote --base-url https://edgecms-api-production.alphareds.workers.dev",
  "smoke:e2e:full": "bun scripts/smoke-e2e.ts --mode local --full"
}
```

## GitHub Actions Integration

After script exists:

- In `deploy-staging.yml`, replace direct `bun run test:prd-smoke:remote` with `bun run smoke:e2e:staging`.
- In `deploy-production.yml`, replace direct `bun run test:prd-smoke:remote` with `bun run smoke:e2e:production`.
- Keep separate health smoke step or let script own health check. Preferred: script owns it to avoid drift.

## Acceptance Criteria

Local:

- `bun run smoke:e2e:local` passes from a clean install.
- Dashboard health object shape `{ status, latencyMs }` does not crash React.
- No visible 500/503/Oops page.
- JSON summary prints pass with mode `local`.

Local live:

- `bun run smoke:e2e:local-live` starts local API and admin.
- `/api/health` returns `ok` or `degraded`.
- Live API integration spec passes.

Remote:

- `bun run smoke:e2e:staging` passes against staging after deploy.
- `bun run smoke:e2e:production` passes against production after deploy.
- Failed remote smoke exits non-zero and prints trace path.

Live persisted:

- `bun run smoke:e2e:staging -- --live-persisted` runs only when `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`, `E2E_TENANT_SLUG`, and `E2E_COLLECTION_SLUG` are present.
- The live persisted spec proves the P0 launch metrics against real backend state: first publish, public API read, and media upload.
- Seed tenant/user/data can be arbitrary, but must be production-safe and cleanup-safe before using the flag against production.

CI:

- `actionlint` remains clean.
- Deployment workflows call the script instead of duplicating smoke logic.

## Risks

- Remote PRD smoke currently mocks most API routes. It validates deployed admin bundle and client workflows, not full persisted backend CRUD.
- Full live CRUD against staging/production now has an optional smoke gate, but it still needs seeded tenant/user credentials and cleanup rules before production use.
- Browser install time can slow deploy workflows. Cache Playwright browsers only after first stable run.

## Follow-Up Iterations

1. Add permanent seeded staging smoke user and tenant so the live persisted smoke can run in CI without manual env setup.
2. Add smoke tags to specs, e.g. `@smoke-core`, `@smoke-live`, `@smoke-full`.
3. Add screenshot-on-final-state for dashboard, entries, schedule, and media pages.
4. Add GitHub workflow artifact upload for smoke summary JSON and failed traces.
5. Add production smoke as read-only until cleanup-safe live data fixtures exist.
