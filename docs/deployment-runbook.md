# EdgeCMS Deployment Runbook

This document covers end-to-end deployment of EdgeCMS, from initial resource provisioning through production deployment and rollback procedures.

## Prerequisites

Before deploying EdgeCMS, confirm that the checkout, target Worker, and D1 migration history belong to the same product. Ensure the following are installed and configured:

| Prerequisite | Minimum Version | Notes |
|---|---|---|
| Cloudflare account | — | With Workers Paid plan (required for Durable Objects, Queues, Vectorize) |
| Wrangler CLI | >= 4.x | `npm install -g wrangler` then `wrangler login` |
| Bun | 1.4.2 | [bun.sh](https://bun.sh) — CI uses the repository's pinned version |
| Git | >= 2.x | For cloning the repository |

Verify your setup:

```bash
wrangler --version
bun --version
wrangler whoami          # Confirm authenticated Cloudflare account
```

## Resource Provisioning

All Cloudflare resources must be created before the first deployment. Run the commands below for each target environment (`staging` and `production`). Replace `<env>` with the environment name.

### D1 Database

```bash
# Create the database
wrangler d1 create edgecms-db-<env>

# Note the database_id from the output and update wrangler.toml:
#   [[env.<env>.d1_databases]]
#   database_id = "<returned-database-id>"
#   migrations_dir = "drizzle/migrations"
```

### KV Namespace

```bash
# Create the KV namespace
wrangler kv namespace create CACHE --env <env>

# Note the namespace ID from the output and update wrangler.toml:
#   [[env.<env>.kv_namespaces]]
#   id = "<returned-namespace-id>"
```

### R2 Bucket

```bash
# Create the R2 bucket
wrangler r2 bucket create edgecms-media-<env>
```

### Queues

```bash
# Create the webhook delivery queue
wrangler queues create edgecms-webhook-queue-<env>

# Create the queue for messages that exhaust platform retries
wrangler queues create edgecms-webhook-dlq-<env>
```

### Vectorize Index

```bash
# Create the vector index for semantic media search
# Dimensions and metric must match the embedding model used by EdgeCMS
wrangler vectorize create edgecms-assets-vectors-<env> \
  --dimensions 768 \
  --metric cosine

# Enable metadata filtering for every field the code filters on.
# MAIN queries filter by `tenantId` and `kind` (content and asset vectors
# share this index). Without these metadata indexes, filtered queries
# fail or degrade silently. Hosted forks may filter additional fields;
# create a metadata index for every filtered field in that codebase.
wrangler vectorize create-metadata-index edgecms-assets-vectors-<env> \
  --propertyName tenantId --type string
wrangler vectorize create-metadata-index edgecms-assets-vectors-<env> \
  --propertyName kind --type string

# Verify both metadata indexes exist before calling provisioning complete
wrangler vectorize list-metadata-index edgecms-assets-vectors-<env>
```

### Durable Objects

Durable Objects (e.g., `PublishScheduler`) are declared in `wrangler.toml` and do not require separate provisioning commands. They are created automatically when the Worker is deployed with the corresponding bindings and migration tags.

Ensure the `[[migrations]]` table is present in the top-level config:

```toml
[[migrations]]
tag = "v1"
new_classes = ["PublishScheduler"]
```

### After Provisioning

After creating all resources, update `wrangler.toml` with the actual IDs returned by each provisioning command. The placeholder values (`STAGING_DATABASE_ID`, `STAGING_KV_NAMESPACE_ID`, `PRODUCTION_DATABASE_ID`, `PRODUCTION_KV_NAMESPACE_ID`) must be replaced with real identifiers.

## Secret Management

Secrets are stored securely in Cloudflare and injected at runtime. They are **not** committed to source control.

Set secrets per environment using:

```bash
wrangler secret put <SECRET_NAME> --env <env>
```

### Required Secrets

| Secret | Description | Required |
|---|---|---|
| `BETTER_AUTH_SECRET` | Signing key for better-auth sessions and tokens | Yes |
| `JWT_HS256_SECRET` | HS256 key for public API JWT verification | Yes |
| `CF_API_TOKEN` | Cloudflare API token for runtime D1/KV/R2 provisioning | Yes |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID (used by runtime provisioning) | Yes |
| `SUPER_ADMIN_EMAILS` | Comma-separated list of super-admin email addresses | Yes |
| `CORS_ALLOWED_ORIGINS` | Comma-separated allowed origins (e.g., `https://cms.example.com`) | Yes |
| `BASE_URL` | Canonical base URL of the deployment (e.g., `https://cms.example.com`) | Yes |
| `QWEN_API_KEY` | Qwen (DashScope) API key for AI features | Yes (if AI enabled) |
| `GEMINI_API_KEY` | Google Gemini API key (fallback AI provider) | Yes (if AI enabled) |
| `AI_GATEWAY_URL` | Cloudflare AI Gateway endpoint URL | Yes (if AI enabled) |
| `ENABLE_AI_IMPORT_REVIEW` | Enables post-launch AI import review beta endpoints | No for `0.1.0`; yes only for beta |
| `WEBHOOK_ALLOWED_HOSTS` | Comma-separated outbound webhook destination hosts or parent domains (e.g., `hooks.example.com,frontend.app`) | Yes if any webhook exists — staging and production deny **every** host when this is unset, so deliveries fail closed instead of reaching an arbitrary destination |

### Example: Setting All Secrets for Production

```bash
ENV=production

wrangler secret put BETTER_AUTH_SECRET --env $ENV
wrangler secret put JWT_HS256_SECRET --env $ENV
wrangler secret put CF_API_TOKEN --env $ENV
wrangler secret put CLOUDFLARE_ACCOUNT_ID --env $ENV
wrangler secret put SUPER_ADMIN_EMAILS --env $ENV
wrangler secret put CORS_ALLOWED_ORIGINS --env $ENV
wrangler secret put BASE_URL --env $ENV
wrangler secret put QWEN_API_KEY --env $ENV
wrangler secret put GEMINI_API_KEY --env $ENV
wrangler secret put AI_GATEWAY_URL --env $ENV
# Post-launch beta only:
# wrangler secret put ENABLE_AI_IMPORT_REVIEW --env $ENV
```

Each command will prompt you interactively for the secret value.

### Listing Secrets

```bash
wrangler secret list --env <env>
```

## GitHub Actions Deployment

Deployment workflows live in `.github/workflows/`:

| Workflow | Trigger | Target | Gates |
|---|---|---|---|
| `deploy-staging.yml` | Push to `main` (when `STAGING_URL` is set) or manual dispatch | `vars.STAGING_URL` | CI, release readiness, build, D1 migrations, deploy, health smoke, PRD smoke |
| `deploy-production.yml` | Manual dispatch or `v*` tag | `vars.PRODUCTION_URL` | CI, production environment approval, release readiness, build, D1 migrations, deploy, health smoke, PRD smoke |

Configure these GitHub environment or repository secrets before using the workflows:

| Secret | Purpose |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Authenticates Wrangler in GitHub Actions |
| `CLOUDFLARE_ACCOUNT_ID` | Selects the Cloudflare account for Wrangler |

Set repository variables `STAGING_URL` and `PRODUCTION_URL` to the deployed Worker URLs. Set the staging and production D1 and KV IDs in `apps/api/wrangler.toml`. Deployment workflows capture a D1 Time Travel recovery point and check the target migration ledger before applying changes. A ledger with applied files missing from the candidate stops the release. Production smoke also checks the health status and package version on the live endpoint.

Runtime Worker secrets such as `BETTER_AUTH_SECRET`, `JWT_HS256_SECRET`, `SUPER_ADMIN_EMAILS`, `CORS_ALLOWED_ORIGINS`, and `BASE_URL` still belong in Cloudflare via `wrangler secret put --env <env>`. GitHub Actions does not write those runtime secrets during deploy.

## E2E Smoke Checks

Use the root smoke runner instead of remembering individual Playwright commands:

| Scope | Command |
|---|---|
| Local mocked admin smoke | `bun run smoke:e2e:local` |
| Local admin + Wrangler API smoke | `bun run smoke:e2e:local-live` |
| Seed local smoke tenant/user/collection | `bun run db:seed:smoke` |
| Local persisted smoke | `bun run smoke:e2e:local-live -- --live-persisted` |
| Custom deployed URL | `BASE_URL=https://<worker-url> bun run smoke:e2e:remote` |
| Staging deployment | `STAGING_URL=https://<worker-url> bun run smoke:e2e:staging` |
| Production deployment | `PRODUCTION_URL=https://<worker-url> bun run smoke:e2e:production` |
| Optional live persisted staging check | `E2E_ADMIN_EMAIL=<email> E2E_ADMIN_PASSWORD=<password> E2E_TENANT_SLUG=<slug> E2E_COLLECTION_SLUG=<collection> STAGING_URL=https://<worker-url> bun run smoke:e2e:staging -- --live-persisted` |
| Broader local UI smoke | `bun run smoke:e2e:full` |

The runner performs merge-marker, admin typecheck, admin build, Playwright Chromium, and mode-specific health checks before the smoke specs. It exits non-zero on failed specs, browser page errors, console errors, visible 500/503 error pages, or a failed `/api/health` check, then prints a compact JSON summary.

Default remote smoke validates health and deployed admin UI regressions. The persisted smoke covers first publish, public API read, and media upload against real backend state. Local runs seed an isolated Wrangler state directory and remove it when the run ends.

## Database Migrations

Migrations must be applied **before** (or immediately after) deploying a new version that depends on schema changes.

```bash
cd apps/api

# Apply migrations to the remote D1 database for the target environment
bunx wrangler d1 migrations apply DB --remote --env staging
bunx wrangler d1 migrations apply DB --remote --env production
```

To verify migration status:

```bash
wrangler d1 migrations list DB --env <env>
```

### Local Development Migrations

For local development against the local D1 emulator:

```bash
cd apps/api
bun run db:migrate:local
```

## Build

The admin SPA must be built before deployment since the Worker serves it via static assets.

```bash
# From the repository root
bun install
bun run build           # Builds both admin SPA and API
```

Or build individually:

```bash
bun run build:admin     # Vite build -> apps/admin/dist/
```

## Deployment

### Staging

```bash
cd apps/api
bun run deploy:staging
```

This runs `bun run --filter edgecms-admin build`, then `bun run build:worker`, then
`cf deploy --mode staging`, which:
1. Rebuilds the admin SPA into `apps/admin/dist/` (the Worker serves it, so a deploy that
   skipped this step would ship whatever `dist/` happened to hold — `dist/` is gitignored and
   routinely hours behind `HEAD`, and a manual/hotfix deploy does not run the CI build job)
2. Bundles the Worker from `src/main.ts`
3. Uploads static assets from `apps/admin/dist/`
4. Deploys to the `edgecms-api-staging` Worker

### Production

```bash
cd apps/api
bun run deploy:production
```

This runs `cf deploy --mode production`, deploying to the `edgecms-api-production` Worker. Use the GitHub Actions workflow to run the production approval and migration gates.

### Default Environment (Development)

There is no bare `bun run deploy` script. A modeless `cf deploy` resolves
development bindings silently, which once shipped the wrong configuration
class. Deploy with an explicit mode instead: `bun run deploy:staging` or
`bun run deploy:production`.

### Full Deployment Checklist

1. Ensure local gates pass: `bun run check:all` **and** `bun run check:release`.
   `check:all` does not include `check:release`, and `check:release` is the only gate that
   resolves the actual deploy artifact (`bunx cf deploy --mode <env> --dry-run`) and asserts the
   cron triggers, D1 database id and account id survived into it. A `cf deploy` once shipped a
   Worker with zero cron triggers while `wrangler.toml` still advertised four — every recovery
   sweep was dead and no other gate noticed.
2. Build deploy artifacts: `bun run build`
3. Capture the D1 restore point *before* migrating: `cd apps/api && bunx wrangler d1 time-travel info DB --env <env> --json` (see [Pre-Deploy: Capture the D1 Restore Point](#pre-deploy-capture-the-d1-restore-point))
4. Apply database migrations: `cd apps/api && bunx wrangler d1 migrations apply DB --remote --env <env>`
5. Deploy the Worker: `cd apps/api && bun run deploy:<env>`
6. Verify the health endpoint: `node -e "fetch('https://<worker-url>/api/health').then(r=>r.json()).then(console.log)"`
7. Run the deploy smoke: `BASE_URL=https://<worker-url> bun run smoke:e2e:remote`

## Rollback Procedures

Cloudflare Workers supports instant rollback to the previous deployment version.

**Two things are true before you touch anything, and they shape every step below:**

1. **`wrangler d1 migrations apply` is forward-only.** There is no "un-apply". A
   database rollback is always *a new migration that reverses the last one*, never
   a rewind of the ledger. `d1_migrations` records applied filenames and never
   forgets them.
2. **Rolling the Worker back does not roll D1 back.** The old code keeps writing to
   the new schema. See
   [Rolled-Back Worker vs. New Schema](#rolled-back-worker-vs-new-schema-the-0033-class)
   for the concrete data-integrity consequence — this is the part that bites hours
   later, not the migration itself.

### Pre-Deploy: Capture the D1 Restore Point

D1 Time Travel is the **primary** database recovery path for a bad migration, and it
only works if you know which point to rewind to. Time Travel retains a continuous
history (30 days on Workers Paid), but a restore to a pre-migration timestamp
destroys **every write after it**. So capture the boundary *before* applying the
migration — after the fact you are guessing between "restore point re-includes the
bad schema" and "restore point silently drops real user writes".

Run this from `apps/api` immediately before `d1 migrations apply`:

```bash
# Record the pre-migration bookmark + timestamp; this is the rollback anchor
bunx wrangler d1 time-travel info DB --env <env> --json | tee "../<env>-pre-migration-bookmark.json"
```

`--env <env>` is `staging` or `production` — those are the only two environment
sections in `apps/api/wrangler.toml`, and wrangler hard-fails on any other value.
The `DB` binding is what both deploy workflows use, and
`.github/workflows/deploy-production.yml` (job `backup`, which `migrate` depends on)
already runs exactly this command and uploads the result as the
`production-d1-bookmark` artifact. Manual deploys must do it themselves.

### Quick Rollback

```bash
# List recent deployments
wrangler deployments list --env <env>

# Roll back to the previous version
wrangler rollback --env <env>
```

`wrangler rollback` reverts to the immediately preceding deployment. The Worker starts serving the old version within seconds.

### Rollback with a Specific Version

```bash
# List deployments to find the target Worker version ID
wrangler deployments list --env <env>

# Roll back to a specific version
wrangler rollback <version-id> --env <env>
```

### Database Rollback

Worker rollback does **not** revert D1. If a deployment included a migration that
must be undone, work the options in this order — they are ordered by blast radius,
and option 1 is the only one that is also a *restore* rather than new damage.

#### 1. Restore with D1 Time Travel (primary)

Requires the bookmark captured in
[Pre-Deploy: Capture the D1 Restore Point](#pre-deploy-capture-the-d1-restore-point).

```bash
cd apps/api

# Confirm the target point looks right before you commit to it
bunx wrangler d1 time-travel info DB --env <env> --timestamp "<captured-timestamp>" --json

# Restore. This replaces the whole database state at that instant.
bunx wrangler d1 time-travel restore DB --env <env> --timestamp "<captured-timestamp>"
```

Consequences you must accept before running the restore:

- Every write after the timestamp is gone. During an incident that includes real
  operator and user content, not just the bad migration.
- The restored database is a **new** D1 instance with a fresh `d1_migrations`
  ledger. Re-deploying forward re-applies every migration file it no longer lists,
  so verify with `bunx wrangler d1 migrations list DB --env <env> --remote` before
  the next deploy, and note `0033_*` in
  [Rolled-Back Worker vs. New Schema](#rolled-back-worker-vs-new-schema-the-0033-class).
- Cache in the `CACHE` KV namespace is now ahead of the data. Purge it (see the
  [Operations Guide](./operations-guide.md), "When to Invalidate Cache").

#### 2. Ship a reverse change as a hotfix migration (supported path)

When you cannot afford the Time Travel data loss, the supported way to produce a
reverse change is the **EMERGENCY HOTFIX PATH** documented in the header of
`apps/api/drizzle/check-migration-journal.mjs`: hand-write the SQL, hand-number it,
and register it in the journal. A reverse change is not a forward schema diff, so
do not use `bun run db:generate` to produce one.

> **`db:generate` is available again (reconciled 2026-12-11).**
> `apps/api/package.json` defines `db:generate` as
> `node drizzle/check-migration-journal.mjs && drizzle-kit generate`, and the
> guard exits 0: the bridge snapshot `meta/0038_snapshot.json` covers the
> journal tail and the historical duplicate prefixes (`0006`, `0033`) are
> frozen exact sets recorded by filename in `d1_migrations` — never rename
> those files. The hotfix path below remains the supported route for reverse
> and emergency changes.

```bash
cd apps/api

# 1. Pick a numeric prefix strictly higher than every existing file.
ls drizzle/migrations/*.sql | tail -1

# 2. Hand-write drizzle/migrations/00NN_<name>.sql containing the reverse DDL.
#    SQLite has no conditional DDL: keep any `ALTER TABLE ... ADD COLUMN` as the
#    single statement in its own file, or a mid-file abort makes it permanently
#    non-re-runnable (`duplicate column name`) and blocks every later migration.

# 3. Append the matching journal entry to drizzle/migrations/meta/_journal.json:
#      { idx: entries.length, version: "6", when: <epoch-ms>, tag: "00NN_<name>", breakpoints: true }
#    Tag order must equal filename sort order.
bun ../../scripts/rebase-migration-journal.ts --dry-run   # content-idempotent

# 4. Prove parity before you push; check:tests gates this too.
bun test --isolate ../../scripts/migration-journal-parity.test.ts

# 5. Preview what the target env considers pending, then apply.
bunx wrangler d1 migrations list DB --env <env> --remote
bun run db:migrate:remote --env <env>
```

Two gates will act on a reverse migration and both are intended:

- The deploy workflows classify pending files with `scripts/classify-migrations.ts`
  (run from the repo root):
  `bun scripts/classify-migrations.ts --pending pending-migrations.json
  --migrations-dir apps/api/drizzle/migrations --out migration-classification.json`.
  `DROP COLUMN` / `DROP TABLE` / `ALTER … RENAME` / unguarded `UPDATE` / `DELETE`
  classify as **destructive** → exit `1` → the release halts. Overriding is
  `allow_destructive_migrations=true` plus the environment reviewer approval, i.e.
  a two-person action.
- `bunx wrangler d1 migrations apply` applies **every** pending file in filename
  order, not just yours. If the target environment is behind for an unrelated
  reason, this ships that too. Read the `migrations list` output above before
  saying yes.

#### Pre-Deploy Census for the Pending 0032–0038 + 0043 Set

Live staging/production databases were recorded only through `0031` (see the
journal guard header in `apps/api/drizzle/check-migration-journal.mjs`). The
next deploy therefore applies `0032`–`0038` together, plus
`0043_youthful_dragon_man.sql` (collection-created ordering index and drops
of the two phantom indexes `entries_published_idx` /
`webhooks_enabled_events_idx`; classifier-flagged for its DROPs, but it
deletes no rows). A classifier dry run on
2026-12-14 (`bun scripts/classify-migrations.ts` with the ten pending
filenames) flags `0032_dedupe_unique_indexes.sql`,
`0036_r2_gc_tenant_unique.sql`, `0037_dead_deliveries_tenant_id.sql`, and
`0043_youthful_dragon_man.sql` as
destructive. Expect the release to halt until
`allow_destructive_migrations=true` plus environment reviewer approval. Before
approving, run this read-only census per environment and attach the output to
the release record:

```bash
# 1. Confirm the pending set and ledger tail
bunx wrangler d1 migrations list DB --env <env> --remote
bunx wrangler d1 execute DB --env <env> --remote \
  --command "SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 5"

# 2. Count duplicate groups 0032 will delete (survivor is MIN(rowid) per key;
#    any count above zero means live rows will be deleted — export them first
#    and confirm the survivors with the data owner before approving)
bunx wrangler d1 execute DB --env <env> --remote --command "
  SELECT 'account' AS t, COUNT(*) AS dup_groups FROM (SELECT 1 FROM account GROUP BY providerId, accountId HAVING COUNT(*) > 1)
  UNION ALL SELECT 'schema_snapshots', COUNT(*) FROM (SELECT 1 FROM schema_snapshots GROUP BY tenant_id, schema_version HAVING COUNT(*) > 1)
  UNION ALL SELECT 'roles', COUNT(*) FROM (SELECT 1 FROM roles GROUP BY tenant_id, name HAVING COUNT(*) > 1)
  UNION ALL SELECT 'relations', COUNT(*) FROM (SELECT 1 FROM relations WHERE relationType = 'one-to-one' GROUP BY sourceEntryId, fieldName HAVING COUNT(*) > 1)
  UNION ALL SELECT 'asset_variants', COUNT(*) FROM (SELECT 1 FROM asset_variants GROUP BY asset_id, variant, format HAVING COUNT(*) > 1)
  UNION ALL SELECT 'cache_tags', COUNT(*) FROM (SELECT 1 FROM cache_tags GROUP BY tag, snapshotKey HAVING COUNT(*) > 1)"

# 3. Count NULL and legacy-'global' tenant rows the 0033 backfill and any
#    future fail-closed rebuild must account for
bunx wrangler d1 execute DB --env <env> --remote --command "
  SELECT 'entries_null' AS t, COUNT(*) FROM entries WHERE tenant_id IS NULL
  UNION ALL SELECT 'entry_versions_null', COUNT(*) FROM entry_versions WHERE tenant_id IS NULL
  UNION ALL SELECT 'cache_tags_null', COUNT(*) FROM cache_tags WHERE tenant_id IS NULL
  UNION ALL SELECT 'collections_global', COUNT(*) FROM collections WHERE tenantId = 'global'
  UNION ALL SELECT 'assets_global', COUNT(*) FROM assets WHERE tenant_id = 'global'
  UNION ALL SELECT 'webhooks_global', COUNT(*) FROM webhooks WHERE tenant_id = 'global'"
```

If `0025`/`0026` previously aborted on an environment, `migrations apply`
retries `0025` and fails before reaching `0032`. Follow the operational note
at the top of `0032_dedupe_unique_indexes.sql` for that environment (apply
`0032` manually first, then re-run migrations apply).

#### Rolled-Back Worker vs. New Schema (the 0033 class)

A schema-adding migration plus a Worker rollback produces silent, deferred damage.
`drizzle/migrations/0033_tenant_columns_backfill.sql` adds nullable `tenant_id` to
`entries`, `entry_versions`, and `cache_tags` and backfills them in 66 bounded
`UPDATE … WHERE "tenant_id" IS NULL AND rowid IN (SELECT rowid … LIMIT 500)`
statements, ending with a convergence `UPDATE … SET "tenant_id" = 'global' WHERE
"tenant_id" IS NULL`. After a clean apply, **no row in those tables has a NULL
`tenant_id`**.

Now roll the Worker back to pre-0033 code. The old writer does not know the column
exists, so it inserts `tenant_id = NULL`. Roll forward again and **the ledger
remembers `0033_tenant_columns_backfill.sql` as applied and will not re-run it** —
those NULL rows stay NULL indefinitely. `wrangler d1 migrations apply` cannot heal
them; only re-running the statements outside the migration ledger can.

What a NULL `tenant_id` actually costs (verified against `apps/api/src`):

- **Not** a tenant-isolation bypass for entries. Reads are scoped by the join on
  the owning collection's `collections.tenantId` column, not the denormalized
  `tenant_id` — see `resolveTenantScope` and the `eq(collections.tenantId, …)`
  predicates in `src/entries/entries.repository.ts` — and `collections.tenantId` is
  declared `notNull()` in `src/database/schema/collections.schema.ts`. A
  rolled-back worker's rows stay visible to their own tenant.
- **Yes**, a mis-scoped write: `snapshotTenantId()` in
  `src/versioning/versioning.service.ts` falls back to `'global'` when the row's
  denormalized `tenantId` is NULL and no request scope is supplied, so the row is
  filed under `global` instead of its real tenant.
- **Yes**, a broken invariant the suite asserts: `src/database/migrations.test.ts`
  checks that no `entry_versions.tenant_id` is NULL or disagrees with its parent
  entry. Divergent rows will fail that check on the next forward migration.
- **Active since round 10, and still rollback-tolerant**: `purgeTenantPredicate` in
  `src/cache/snapshot.service.ts` is the one non-test predicate that filters on
  `cache_tags.tenant_id`, and `invalidateByTags` now receives a tenant scope from
  `src/commands/engine.ts`, `src/entries/publishing-effects.ts`,
  `src/collections/collections.service.ts`, `src/versioning/versioning.service.ts` and
  `src/tenants/tenant-reclamation.ts`. It is deliberately
  `OR(eq(cache_tags.tenant_id, <scope>), IS NULL)`, never a strict equality: a strict
  predicate would DROP the NULL rows this very section is about, turning a cross-tenant
  over-purge into a same-tenant UNDER-purge (stale published content after an unpublish).
  A rolled-back worker's NULL-attributed rows therefore stay reachable by every purge, so
  this predicate neither worsens nor repairs the 0033 hazard. `scripts/rollback-doc-executability.test.ts`
  pins this shape; if the predicate is changed to strict equality, that test and this
  bullet must both be revisited.

Safe recovery is to **deliberately re-run the idempotent statements from 0033**, not
to re-apply the migration. Every statement in that file is `WHERE "tenant_id" IS
NULL` guarded and the indexes are `CREATE INDEX IF NOT EXISTS`, and the `ADD COLUMN`
statements live in their own files (`0033_01`/`0033_02`/`0033_03`), so re-running
this one file cannot hit `duplicate column name`. Re-run it top-to-bottom so the
join-derived batches execute **before** the `'global'` convergence, otherwise rolled
back rows get stamped `global` instead of their true tenant:

```bash
cd apps/api

# How much damage there is, per table
bunx wrangler d1 execute DB --env <env> --remote --json \
  --command "SELECT 'entries' AS t, COUNT(*) AS n FROM entries WHERE tenant_id IS NULL
             UNION ALL SELECT 'entry_versions', COUNT(*) FROM entry_versions WHERE tenant_id IS NULL
             UNION ALL SELECT 'cache_tags', COUNT(*) FROM cache_tags WHERE tenant_id IS NULL"

# Re-heal the NULL rows, outside the migration ledger (idempotent; does not
# touch d1_migrations). Prefer the individual guarded UPDATEs over the whole
# file if you only need one table.
bunx wrangler d1 execute DB --env <env> --remote --file=drizzle/migrations/0033_tenant_columns_backfill.sql
```

Re-running 0033 also does not re-mark it as applied, so the ledger stays honest for
future deploys. Generalise the rule: **for any rolled-back Worker, enumerate the
columns its code no longer writes and check whether anything backfilled them once.**

### Rollback Verification

After rolling back, verify:

```bash
# Health check
curl https://<worker-url>/api/health

# Check the active deployment
wrangler deployments list --env <env>
```

## DNS and Custom Domain Setup

### Adding a Custom Domain

1. Ensure the domain (or a parent zone) is active in Cloudflare DNS.
2. Add a custom domain to the Worker:
   ```bash
   wrangler domains add <your-domain.com> --env <env>
   ```
3. Cloudflare will automatically configure a DNS CNAME record and provision a TLS certificate.

### Manual DNS Configuration

If you prefer manual DNS setup:

1. Go to the Cloudflare dashboard for your zone.
2. Add a CNAME record pointing to your Worker's `*.workers.dev` subdomain:
   ```
   Type:  CNAME
   Name:  cms              (or your subdomain)
   Target: edgecms-api-production.<account>.workers.dev
   Proxy: Proxied (orange cloud)
   ```
3. In the Worker settings, add the custom domain as a route pattern:
   ```
   cms.example.com/*
   ```

### Environment-Specific Domains

A typical setup uses separate subdomains per environment:

| Environment | Domain |
|---|---|
| Staging | `cms-staging.example.com` |
| Production | `cms.example.com` |

### TLS and Security

- Cloudflare automatically provisions and renews TLS certificates for custom domains.
- Enable "Always Use HTTPS" in the Cloudflare dashboard for the zone.
- Consider enabling "Minimum TLS Version: 1.2" under SSL/TLS settings.
