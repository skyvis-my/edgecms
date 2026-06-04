# EdgeCMS Production Release Plan

Date: 2026-06-03
Release: `0.1.0`
Target environment: `production`
Current status: Phase 4 staging rehearsal GO; production deployment remains NO-GO until secret hardening, production preflight, and production deployment checks pass.

## Goal

Release EdgeCMS `0.1.0` to Cloudflare Workers production with verified infrastructure bindings, clean local quality gates, a staging rehearsal, production migration evidence, rollback path, and post-deploy monitoring.

## Current Release Gate

The original `apps/api/wrangler.toml` placeholder Cloudflare resource IDs were resolved on 2026-06-03 using Wrangler CLI against Cloudflare account `4d2ebaa1400c22bbc9d6ac132a982ace`.

`bun run check:release` now returns `Release readiness: GO`.

Do not deploy production until Phase 2, Phase 5, and Phase 6 are complete.

## Release Scope

In scope:

- Admin SPA build served by the API Worker static assets binding.
- Elysia API Worker deploy to `edgecms-api-production`.
- D1 schema migrations from `apps/api/drizzle/migrations`.
- Production bindings for D1, KV, R2, Vectorize, Durable Objects, and queues.
- Auth, admin, public API, plugin, asset, sync, webhook, and health-check smoke coverage.
- P0 launch success metrics:
  - First publish works.
  - Published content is readable through the public API.
  - Media workflow works.
- P1 launch improvement:
  - Optional live persisted smoke proves first publish, public API read, and media upload with arbitrary seeded tenant/user/data.

Out of scope:

- New product features.
- AI import review. It is post-launch and must stay disabled unless `ENABLE_AI_IMPORT_REVIEW=true` and `VITE_ENABLE_AI_IMPORT_REVIEW=true` are explicitly set for a beta environment.
- Schema refactors not already represented by committed migrations.
- Domain or DNS changes beyond already approved production routing.
- Any deploy that bypasses release readiness gates.

## Go Criteria

Production can proceed only when all criteria are true:

- `bun run check:release` returns `Release readiness: GO`.
- `bun run check:all` passes on the release candidate commit.
- `bun run build` passes and produces the admin dist consumed by the Worker.
- Staging deploy completes with production-equivalent bindings.
- Staging migrations complete without data or schema errors.
- Staging smoke tests pass against deployed URL.
- Live persisted smoke passes in staging when seed credentials and arbitrary test tenant/collection are provided.
- Production secrets are present in Cloudflare Workers.
- D1 pre-migration backup or restore bookmark is recorded.
- Rollback target is recorded and rollback operator is User.

## Phase 0: Release Candidate Freeze

Owner: release lead

Actions:

1. Confirm release branch and commit.
2. Reject feature changes after freeze except release blockers.
3. Confirm `package.json`, workspace package versions, `apps/api/src/version.ts`, and `CHANGELOG.md` all reference `0.1.0`.
4. Record candidate commit SHA in release notes.

Verify:

```bash
git status --short --branch
git rev-parse HEAD
bun run check:release
```

Exit:

- GO if only known blocker is Cloudflare placeholder IDs.
- NO-GO if version, changelog, deploy workflow, or migration config checks fail.

## Phase 1: Cloudflare Resource Readiness

Owner: infrastructure operator

Actions:

1. Provision or confirm staging resources:
   - D1: `edgecms-db-staging`
   - KV: `edgecms-cache-staging`
   - R2: `edgecms-media-staging`
   - Vectorize: `edgecms-assets-vectors-staging`
   - Queue: `edgecms-webhook-queue-staging`
2. Provision or confirm production resources:
   - D1: `edgecms-db-production`
   - KV: `edgecms-cache-production`
   - R2: `edgecms-media-production`
   - Vectorize: `edgecms-assets-vectors-production`
   - Queue: `edgecms-webhook-queue-production`
3. Replace placeholder D1 and KV IDs in `apps/api/wrangler.toml`.
4. Confirm each D1 binding keeps `migrations_dir = "drizzle/migrations"`.

Verify:

```bash
bun run check:release
```

Exit:

- GO when placeholder ID failures disappear.
- NO-GO while any `STAGING_*` or `PRODUCTION_*` placeholder remains.

Execution receipt (2026-06-03):

- Cloudflare account: `4d2ebaa1400c22bbc9d6ac132a982ace`
- Created D1 databases: `edgecms-db-staging`, `edgecms-db-production`
- Created KV namespaces: `edgecms-cache-staging`, `edgecms-cache-production`
- Created R2 buckets: `edgecms-media-staging`, `edgecms-media-production`
- Created Vectorize indexes: `edgecms-assets-vectors-staging`, `edgecms-assets-vectors-production`
- Created queues: `edgecms-webhook-queue-staging`, `edgecms-webhook-queue-production`
- Updated `apps/api/wrangler.toml` D1 and KV IDs.
- Verified `bun run check:release` returns `Release readiness: GO`.

## Phase 2: Secret Readiness

Owner: infrastructure operator

Required production secrets:

- `BETTER_AUTH_SECRET`
- `JWT_HS256_SECRET`
- `CF_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `SUPER_ADMIN_EMAILS`
- `CORS_ALLOWED_ORIGINS`
- `BASE_URL`
- Generic OpenAI-compatible API key if AI features are enabled
- Generic OpenAI-compatible base URL if AI features are enabled and the provider is not the default endpoint
- Generic model name for the selected AI provider
- `ENABLE_AI_IMPORT_REVIEW=true` only for post-launch AI import beta environments.

Actions:

1. Set secrets for `production`.
2. Set equivalent safe test secrets for `staging`.
3. Confirm `BASE_URL` and `CORS_ALLOWED_ORIGINS` match deployed domains.
4. Confirm AI config is provider-neutral: the runtime should accept an OpenAI-compatible base URL, API key, and model name rather than hard-coding a vendor-specific secret name.
5. Leave AI import review disabled for the `0.1.0` production launch.
5. Confirm no secret values are committed to the repo.

Verify:

```bash
cd apps/api
wrangler secret list --env production
wrangler secret list --env staging
```

Exit:

- GO when required secret names exist in both envs.
- NO-GO if auth, JWT, Cloudflare runtime, admin email, base URL, or CORS secrets are missing.

## Phase 3: Local Quality Gates

Owner: release engineer

Actions:

1. Install dependencies from lockfile.
2. Run release readiness.
3. Run type, unit, schema, and lint gates.
4. Build admin and API workspaces.
5. Run PRD smoke tests locally if environment fixtures are available.

Verify:

```bash
bun install
bun run check:release
bun run check:all
bun run build
bun run check:all:full
```

Exit:

- GO when commands pass or documented fixture-only e2e failures are accepted by release lead.
- NO-GO for type errors, lint errors, failing unit/schema tests, failed build, or unresolved release readiness failures.

Execution receipt (2026-06-03):

- `bun run check:release` returned `Release readiness: GO`.
- `bun run check:all` passed.
- `bun run build` passed.
- Focused Worker export and app integration verification passed: `bun test apps/api/src/tests/app.contract.test.ts apps/api/src/tests/main.test.ts`.

## Phase 4: Staging Deployment Rehearsal

Owner: release engineer

Actions:

1. Apply staging D1 migrations.
2. Deploy staging Worker.
3. Run health check.
4. Run remote admin smoke tests against staging URL.
5. Run live persisted smoke if seed env is available.
6. Verify admin static assets resolve through Worker fallback.
7. Verify API routes still respond under `/api/*`.

Verify:

```bash
cd apps/api
wrangler d1 migrations apply edgecms-db-staging --env staging --remote
bun run deploy:staging
cd ../..
bun run smoke:e2e:staging
E2E_ADMIN_EMAIL=<email> E2E_ADMIN_PASSWORD=<password> E2E_TENANT_SLUG=<slug> E2E_COLLECTION_SLUG=<collection> bun run smoke:e2e:staging -- --live-persisted
```

Manual checks:

- Login page loads.
- Admin tenant routes load.
- Public API health endpoint returns 200.
- Static asset refresh on nested admin route returns SPA, not 404.
- Webhook queue config appears in Cloudflare dashboard.

Exit:

- GO when staging deploy, migrations, and smoke checks pass.
- NO-GO if staging deploy needs manual hotfix outside release candidate.

Execution receipt (2026-06-03):

- Applied all pending migrations to remote D1 database `edgecms-db-staging`; follow-up migration list returned no pending migrations.
- First staging deploy failed because `BETTER_AUTH_SECRET` was missing at Worker startup.
- Bootstrapped `edgecms-api-staging` with a generated staging-only `BETTER_AUTH_SECRET` environment variable so the Worker could be created.
- Retried deploy and found Cloudflare Queue consumer attachment failed because the Worker default export did not expose a `queue` handler.
- Fixed Worker export shape so default export exposes both `fetch` and `queue`; focused tests, `bun run check:all`, `bun run check:release`, API build, and root build passed.
- Patched static asset routing so exact `/api` routes to Worker instead of SPA fallback.
- Redeployed staging successfully:
  - URL: `https://edgecms-api-staging.alphareds.workers.dev`
  - Version ID: `42278646-cb16-4b00-842b-72e2c417bb1d`
  - Queue producer and consumer attached to `edgecms-webhook-queue-staging`.
- Smoke checks passed:
  - `/api/health` returned JSON 200.
  - `/api` returned JSON 200.
  - `/` returned HTML 200.
  - `/tenants/demo/dashboard` returned HTML 200 through SPA fallback.

Residual risk:

- Staging currently uses a generated `BETTER_AUTH_SECRET` plain Worker variable created for bootstrap. Converting it to a Wrangler secret failed because Cloudflare reported the binding name already in use. Before production, confirm a clean secret-first path or remove the plain variable through Cloudflare settings/API and replace it with a secret.

## Phase 5: Production Preflight

Owner: release lead

Actions:

1. Confirm staging rehearsal evidence.
2. Confirm candidate SHA matches reviewed release candidate.
3. Export or bookmark current production D1 state.
4. Confirm rollback command and previous deployment target.
5. Confirm User has operator access to Cloudflare dashboard and Wrangler CLI.
6. Announce deploy window and freeze duration.

Verify:

```bash
cd apps/api
wrangler deployments list --env production
wrangler d1 time-travel info edgecms-db-production --env production
```

Exit:

- GO when backup/restore point and rollback target are recorded.
- GO only if User confirms rollback authority and access.
- NO-GO if production backup path is unverified.

## Phase 6: Production Deployment

Owner: release engineer

Actions:

1. Apply production D1 migrations.
2. Deploy production Worker.
3. Run health check immediately.
4. Run remote smoke tests against production URL.
5. Record deployed version, deployment ID, and candidate SHA.

Verify:

```bash
cd apps/api
wrangler d1 migrations apply edgecms-db-production --env production --remote
bun run deploy:production
cd ../..
BASE_URL=<production-url> bun run test:prd-smoke:remote
bun run smoke:e2e:production
```

Manual checks:

- `GET /api/health` returns 200.
- Admin app loads from production Worker.
- Auth session flow works.
- Public content API responds.
- First publish, public API read, and media workflow are proven by staging live persisted smoke or by a documented production-safe seeded run.
- Queue-backed webhook path has no immediate delivery errors.

Exit:

- GO when health, admin, API, and smoke checks pass.
- NO-GO if production deploy fails, health check fails, or migrations produce unexpected DB state.

## Phase 7: Post-Deploy Watch

Owner: release lead and on-call operator

Duration: first 60 minutes after production deploy.

Monitor:

- Worker error rate.
- Worker CPU time and request duration.
- D1 read/write errors.
- KV cache miss spikes.
- R2 media errors.
- Webhook queue backlog and retry count.
- Auth failures and CSRF/rate-limit errors.

Verify:

```bash
cd apps/api
wrangler tail --env production
wrangler queues list
```

Exit:

- Release complete if no Sev 1 or Sev 2 issue appears during watch window.
- Roll back if core admin, auth, public API, DB writes, or asset reads are degraded.

## Rollback Plan

Rollback owner: User.

Worker rollback:

```bash
cd apps/api
wrangler deployments list --env production
wrangler rollback --env production
```

Database rollback:

- Prefer Cloudflare D1 Time Travel for point-in-time restore.
- Do not run reverse migrations manually unless a tested rollback script exists.
- If schema rollback is required, freeze writes first and preserve current production snapshot.

Rollback verification:

```bash
curl https://<production-url>/api/health
cd apps/api
wrangler deployments list --env production
```

Rollback is mandatory when:

- Production health check fails after deploy.
- Auth blocks super-admin access.
- D1 writes fail for core content flows.
- Public API returns incorrect or empty content for known fixtures.
- Worker errors spike and cannot be mitigated within deploy window.

## Release Evidence Checklist

Record these before marking release complete:

- Release candidate SHA.
- `bun run check:release` output summary.
- `bun run check:all` output summary.
- `bun run build` output summary.
- Staging migration result.
- Staging deployment ID.
- Staging smoke result.
- Production D1 backup or Time Travel bookmark.
- Production migration result.
- Production deployment ID.
- Production smoke result.
- Live persisted staging smoke result or documented reason it was skipped.
- Rollback target deployment ID.
- Rollback owner/access confirmation from User.
- Post-deploy watch result.

## Final Decision

Current decision: STAGING GO; PRODUCTION NO-GO.

Reason: staging resources, migrations, deploy, queue binding, asset fallback, smoke checks, and local release gates passed. Production remains blocked until Phase 2 secret hardening, Phase 5 production preflight, and Phase 6 production deploy checks complete.

Next required action: resolve the staging `BETTER_AUTH_SECRET` plain variable into a secret-safe path, set required production secrets, then run production preflight before applying production migrations or deploying production.
