# EdgeCMS Production Release Plan

Date: 2026-06-01

Goal: release EdgeCMS `0.1.0` to production with evidence-backed GO/NO-GO gates, safe rollback, and post-deploy verification.

Current status: NO-GO.

Known blockers:
- Working tree is dirty. Freeze scope and isolate the release candidate before tagging or deploying.
- `apps/api/wrangler.toml` still contains Cloudflare binding placeholders for staging and production D1/KV IDs.
- Production deploy naming must stay consistent: `apps/api/package.json` and `apps/api/wrangler.toml` currently use `production`; docs, migrations, and CI must keep using that env name.
- `bun run check:release` currently fails on placeholder bindings.

Allowed areas:
- Release config, Cloudflare env config, CI/CD, version/changelog metadata, deployment docs, smoke tests, and release verification artifacts.

Do not touch:
- Unrelated product features, schema redesigns, admin UX rewrites, or speculative hardening not required for this release.

Release risks:
- Tenant isolation and auth regression.
- D1 migration/data loss.
- Wrong Cloudflare env deploy target.
- Worker static assets out of sync with API code.
- Queue, Durable Object, R2, KV, and Vectorize binding drift.
- CORS or auth secrets misconfigured in production.
- AI/provider cost or secret leakage.

## Phase 0: Release Candidate Freeze

Objective: produce a clean, reviewable release candidate.

Steps:
1. Inspect current diff and classify each change as release-critical, follow-up, or unrelated.
2. Move unrelated work out of the release candidate or leave it unstaged.
3. Confirm branch and remote state:
   ```bash
   git branch --show-current
   git status --short
   git fetch origin
   git rev-list --left-right --count HEAD...origin/main
   ```
4. Confirm version metadata:
   ```bash
   bun run check:release
   ```

Exit criteria:
- Release candidate diff contains only intentional release work.
- `CHANGELOG.md`, root package, workspace package versions, and `apps/api/src/version.ts` agree.
- No deploy proceeds while `check:release` is red.

## Phase 1: Infrastructure And Config Readiness

Objective: remove all operator-side blockers before staging or production deploy.

Steps:
1. Provision or confirm Cloudflare production resources:
   ```bash
   cd apps/api
   wrangler d1 create edgecms-db-production
   wrangler kv namespace create CACHE --env production
   wrangler r2 bucket create edgecms-media-production
   wrangler queues create edgecms-webhook-queue-production
   wrangler vectorize create edgecms-assets-vectors-production --dimensions 768 --metric cosine
   ```
2. Replace these placeholders in `apps/api/wrangler.toml`:
   - `STAGING_DATABASE_ID`
   - `STAGING_KV_NAMESPACE_ID`
   - `PRODUCTION_DATABASE_ID`
   - `PRODUCTION_KV_NAMESPACE_ID`
3. Verify production env naming stays normalized.
   - `apps/api/wrangler.toml` should define `[env.production]`.
   - `apps/api/package.json`: `deploy:production` should call `wrangler deploy --env production`.
   - Docs, CI, and migration commands should use the same env name.
   - Each env D1 binding should set `migrations_dir = "drizzle/migrations"` so Wrangler migration commands read the repo migration folder.
4. Set production secrets:
   ```bash
   cd apps/api
   wrangler secret put BETTER_AUTH_SECRET --env production
   wrangler secret put JWT_HS256_SECRET --env production
   wrangler secret put CF_API_TOKEN --env production
   wrangler secret put CLOUDFLARE_ACCOUNT_ID --env production
   wrangler secret put SUPER_ADMIN_EMAILS --env production
   wrangler secret put CORS_ALLOWED_ORIGINS --env production
   wrangler secret put BASE_URL --env production
   wrangler secret put QWEN_API_KEY --env production
   wrangler secret put GEMINI_API_KEY --env production
   wrangler secret put AI_GATEWAY_URL --env production
   ```
5. Verify secret names, not values:
   ```bash
   cd apps/api
   wrangler secret list --env production
   ```

Exit criteria:
- `bun run check:release` passes.
- `wrangler.toml` has real Cloudflare IDs for the release target.
- One production env name is used consistently.
- Required secrets exist in Cloudflare.

## Phase 2: Local Release Gates

Objective: prove the release candidate is buildable, tested, and security-reviewed before staging.

Commands:
```bash
bun install --frozen-lockfile
bun run check:all
bun run check:release
bun run build
bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts
bun run test:prd-smoke
```

High-stakes release gate:
- Run the EdgeCMS skepticism gate from `docs/Agentic_Skepticism_Playbook.md`.
- Required critics: `security_critic`, `data_critic`, `release_critic`, and `edge_perf_critic`.
- Any unresolved High severity finding blocks release unless explicitly accepted.

Exit criteria:
- All commands pass from a clean release candidate.
- Benchmark contract stays under budget or any regression has documented acceptance.
- Critic report has no unresolved High severity finding.

## Phase 3: Staging Deployment Rehearsal

Objective: rehearse exact production steps against staging.

Steps:
1. Backup or snapshot staging D1 before migrations.
2. Apply migrations:
   ```bash
   cd apps/api
   wrangler d1 migrations apply DB --remote --env staging
   ```
3. Deploy staging:
   ```bash
   bun run build:admin
   cd apps/api
   bun run deploy:staging
   ```
4. Smoke staging:
   ```bash
   wrangler deployments list --env staging
   ```
   Browser/API checks:
   - `GET /api/health` returns `200` with `status` of `ok` or accepted `degraded`.
   - Admin app loads from the Worker static asset path.
   - Login/session works.
   - Tenant-scoped admin route requires auth and tenant context.
   - Public collection route still works without admin auth.
   - Create, edit, publish, and read one test entry.
   - Upload and read one test media asset.
   - Webhook test delivery enqueues or records expected result.
   - Sync pull/push smoke still returns valid envelopes.
   - AI gateway path is either working or intentionally disabled with safe failure.
5. Monitor staging logs for at least 15 minutes:
   ```bash
   cd apps/api
   wrangler tail --env staging
   ```

Exit criteria:
- Staging deploy is green.
- Smoke checklist passes.
- No new auth, tenant, D1, queue, R2, KV, Vectorize, or Worker runtime errors.

## Phase 4: Production Preflight

Objective: make rollback and observability ready before touching production.

Steps:
1. Record current production deployment ID:
   ```bash
   cd apps/api
   wrangler deployments list --env production
   ```
2. Create production D1 backup or confirm D1 Time Travel restore point.
3. Confirm migration list:
   ```bash
   cd apps/api
   wrangler d1 migrations list DB --env production
   ```
4. Confirm production DNS/custom domain and TLS.
5. Confirm monitoring owner, rollback owner, and release window.
6. Prepare rollback command:
   ```bash
   cd apps/api
   wrangler rollback --env production
   ```

Exit criteria:
- Rollback target is known.
- Backup/restore route is confirmed.
- Production smoke checklist owner is assigned.
- No unresolved staging issue remains.

## Phase 5: Production Deployment

Objective: deploy once, verify immediately, and stop if signals are bad.

Steps:
1. Apply production migrations:
   ```bash
   cd apps/api
   wrangler d1 migrations apply DB --remote --env production
   ```
2. Build admin assets:
   ```bash
   bun run build:admin
   ```
3. Deploy production:
   ```bash
   cd apps/api
   bun run deploy:production
   ```
4. Record deployed version:
   ```bash
   cd apps/api
   wrangler deployments list --env production
   ```

Immediate smoke:
- `GET /api/health`
- Admin app first load.
- Login/session.
- Tenant admin route auth.
- Public content read.
- Entry create/edit/publish/read.
- Media upload/read.
- Webhook test delivery.
- Sync pull/push smoke.
- API response version/header metadata.

Exit criteria:
- Production smoke passes.
- Logs stay clean during initial verification.
- Release owner records deployment ID, commit SHA, version, and smoke evidence.

## Phase 6: Post-Deploy Watch

Objective: keep production under observation long enough to catch runtime issues.

Watch for 60 minutes:
- Worker exception rate.
- `/api/health` status.
- Auth/session failures.
- Tenant isolation errors or 403/404 spikes.
- D1 query failures.
- Queue backlog and webhook retries.
- R2 media read/write failures.
- KV/cache errors.
- Vectorize search errors.
- AI gateway failures or cost spike.
- Admin static asset 404s.

Rollback triggers:
- Auth/session outage.
- Tenant data leak or tenant boundary regression.
- D1 migration corrupts data or blocks core reads/writes.
- Worker exceptions affect core admin/public routes.
- Static admin app cannot load in production.
- Webhook queue failure causes repeated retries or backlog growth.

Rollback steps:
1. Roll back Worker:
   ```bash
   cd apps/api
   wrangler rollback --env production
   ```
2. If migration caused the issue, stop writes if possible and execute the documented D1 restore/reverse-migration path from `docs/deployment-runbook.md`.
3. Re-run production smoke after rollback.
4. Record incident notes and follow-up fixes before attempting another release.

## Final GO Criteria

Production release is GO only when:
- `git status --short` is clean or release candidate staging is intentionally scoped.
- `bun run check:all` passes.
- `bun run check:release` passes.
- `bun run build` passes.
- API benchmark contract passes.
- Staging rehearsal passes.
- Critic gate has no unresolved High severity finding.
- Production Cloudflare resource IDs and secrets are real.
- Production env naming is consistent.
- Rollback and D1 restore path are confirmed.

Production release is NO-GO if any criterion above is false.
