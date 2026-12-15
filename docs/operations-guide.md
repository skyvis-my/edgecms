# EdgeCMS Operations Guide

This guide covers day-to-day operational monitoring, troubleshooting, backup, and maintenance procedures for EdgeCMS.

## Health Check Monitoring

EdgeCMS exposes a health endpoint that verifies core dependencies are reachable.

### Endpoint

```
GET /api/health
```

### Expected Response (200 OK)

```json
{
  "status": "ok",
  "timestamp": "2026-03-12T12:00:00.000Z",
  "version": "0.1.0",
  "subsystems": {
    "database": { "status": "ok", "latencyMs": 3 },
    "cache": { "status": "ok", "latencyMs": 1 },
    "media": { "status": "ok", "latencyMs": 0 },
    "assets": { "status": "ok", "latencyMs": 0 },
    "scheduler": { "status": "ok", "latencyMs": 0 },
    "webhooks": { "status": "ok", "latencyMs": 0 }
  }
}
```

### Monitoring Setup

Configure an uptime monitor (Cloudflare Health Checks, UptimeRobot, Pingdom, etc.) to poll the health endpoint:

| Setting | Value |
|---|---|
| URL | `https://<your-domain>/api/health` |
| Method | GET |
| Expected status | 200 |
| Interval | 60 seconds |
| Timeout | 10 seconds |
| Alert on | 2+ consecutive failures |

### Alertable Background Events

Every event below means a scheduled sweep or a cache purge **could not do its work and said so**.
They are deliberately distinct from the healthy paths, because the failure mode these guard against is
a pass that reports success while leaving work owed — stale content served, or R2 objects billed and
retained after deletion. Grep the event name in `apps/api/src` to find the emitter.

| Event | Level | Meaning | Action |
|---|---|---|---|
| `cron_asset_gc_inconclusive` | error | The `asset_gc` cron ran but could not read `r2_gc_outbox`; owed R2 deletes are still queued | Alert. Check D1 health; the next pass is the only retry |
| `asset_gc_sweep_inconclusive` | error | Same unreadable outbox, reached through `POST /gc` instead of cron | Alert; `r2Gc.inconclusive` is in the response body |
| `r2_gc_claim_failed` | error | A `claimPending` read failed (raised from warn in round 10) | Any dashboard keyed on it as a warning needs re-pointing |
| `cache_tags_purge_read_truncated` | warn | The purge-index read hit `CACHE_TAG_PURGE_INDEX_MAX_KEYS`; snapshots past the cap were never enumerated | Alert on rate. Sustained growth means the tag index needs pruning |
| `cache_invalidation_purge_truncated` | error | A specific invalidation is known-partial, so it must not be certified | Correlate with the event above |
| `rest_cache_invalidation_incomplete` | error | A publish/create purge left failed or unenumerated keys | Stale content serves until TTL; check KV health |
| `collection_cache_invalidate_incomplete` | error | A collection rename left part of the purge undone | Old URL may still serve from edge and KV |
| `rollback_cache_invalidation_incomplete` | error | After a rollback, some version counters did not move | The pre-rollback payload is still served until TTL |
| `tenant_delete_kv_invalidate_incomplete` | error | A deleted tenant's snapshots are still reachable | Re-run teardown once KV is healthy; the tenant row is already gone |
| `asset_vector_unparsable_id` | error | Vectorize returned an id the asset table cannot parse: the two writers of the shared index disagree on id shape | Treat as a release gate, not noise |
| `asset_vector_unresolved_id` | warn | The index vouched for asset ids the table cannot resolve | Semantic search is returning stale orphans |
| `bootstrap_status_probe_failed` | error | `/api/bootstrap/status` could not answer; it returns 503 and makes no onboarding claim | Check D1 — a 503 here is not "first run" |

### Health Check Failures

If the health endpoint returns a non-200 status or times out:

1. Check Cloudflare Worker status on the [Cloudflare dashboard](https://dash.cloudflare.com/) under Workers > edgecms-api-<env> > Logs.
2. Review real-time logs: `wrangler tail --env <env>`
3. Verify D1 database connectivity by running a test query in the dashboard.
4. Check for recent deployments that may have introduced a regression: `wrangler deployments list --env <env>`

## Common Error Codes and Troubleshooting

### HTTP Error Codes

| Code | Meaning | Common Causes | Resolution |
|---|---|---|---|
| 400 | Bad Request | Malformed JSON body, ArkType validation failure, missing required fields | Check request payload against API schema |
| 401 | Unauthorized | Missing or expired session token, invalid API key | Re-authenticate; verify `BETTER_AUTH_SECRET` is set correctly |
| 403 | Forbidden | User lacks required role/permission for the resource | Verify user roles and tenant membership |
| 404 | Not Found | Resource does not exist, wrong tenant slug, incorrect route | Verify the URL path and resource IDs |
| 409 | Conflict | Duplicate slug, unique constraint violation | Use a different slug or check for existing resources |
| 413 | Payload Too Large | Upload exceeds R2/Worker limits | Reduce file size; Worker request body limit is 100 MB |
| 429 | Too Many Requests | Rate limit exceeded | Wait and retry with exponential backoff; see Rate Limit Tuning below |
| 500 | Internal Server Error | Unhandled exception in service/repository layer | Check `wrangler tail` logs for stack trace |
| 503 | Service Unavailable | Worker cold start timeout, D1 overloaded | Retry; check Cloudflare status page for platform issues |

### Worker-Specific Errors

| Error | Cause | Resolution |
|---|---|---|
| `Error: D1_ERROR: no such table` | Migrations not applied | From `apps/api`, run `bun run db:migrate:remote --env <env>` |
| `Error: Network connection lost` | D1 transient failure | Automatic retry in most cases; monitor frequency |
| `Durable Object not found` | Missing DO migration or binding | Verify `[[migrations]]` tag and `[[durable_objects.bindings]]` in wrangler.toml |
| `Queue send failed` | Queue does not exist or binding mismatch | Verify queue was provisioned and binding name matches wrangler.toml |
| `R2: NoSuchBucket` | R2 bucket not created for environment | Run `wrangler r2 bucket create edgecms-media-<env>` |
| `Vectorize: index not found` | Vectorize index not provisioned | Run `wrangler vectorize create edgecms-assets-vectors-<env> --dimensions 768 --metric cosine` |

### Debugging with Live Logs

Stream real-time Worker logs to your terminal:

```bash
wrangler tail --env <env>
```

Add filters to reduce noise:

```bash
# Only errors
wrangler tail --env <env> --status error

# Filter by specific path
wrangler tail --env <env> --search "/api/tenants"
```

## D1 Backup Strategy

### Automatic Time Travel

Cloudflare D1 includes built-in Time Travel, which retains a continuous history of changes for up to 30 days (Workers Paid plan).

Time Travel is the **primary** database recovery path for a bad migration. The
canonical procedure, including the pre-deploy capture step and the incident
ordering, lives in the
[Deployment Runbook — Database Rollback](./deployment-runbook.md#database-rollback);
this section is the reference for the commands.

#### Restoring to a Point in Time

Address the database by its `DB` binding, not by a literal database name: the
binding is what resolves through `[env.<env>.d1_databases]` in
`apps/api/wrangler.toml` (`edgecms-db-staging` / `edgecms-db-production`), and it is
what both deploy workflows use. Run from `apps/api`:

```bash
# Capture the recovery bookmark/timestamp BEFORE a migration is applied.
# `time-travel info` has no --bookmark flag; --timestamp is optional (current point).
bunx wrangler d1 time-travel info DB --env <env> --json

# Inspect a specific point before committing to it
bunx wrangler d1 time-travel info DB --env <env> --timestamp "<captured-timestamp>" --json

# Restore the database to that point
bunx wrangler d1 time-travel restore DB \
  --timestamp "<captured-timestamp>" \
  --env <env>
```

`--env` accepts only `staging` or `production`; any other value makes wrangler fail
with `No environment found in configuration with name "<value>"`.

**Warning:** Time Travel restore replaces the entire database state. All changes after the target timestamp will be lost. Always verify the target timestamp before restoring.

**Two consequences a restore does not undo:**

1. The restored database gets a fresh `d1_migrations` ledger, so
   `wrangler d1 migrations apply` will re-run every file the restored point does not
   list. Check with `bunx wrangler d1 migrations list DB --env <env> --remote` before
   the next deploy. `wrangler` migrations are forward-only — there is no un-apply.
2. The `CACHE` KV namespace is not part of the D1 snapshot and is now ahead of the
   data — purge it (see [When to Invalidate Cache](#when-to-invalidate-cache)).

### Manual Export

For offline backups or cross-environment cloning:

```bash
# Export the entire database to a SQL file
wrangler d1 export edgecms-db-<env> \
  --output ./backups/edgecms-db-<env>-$(date +%Y%m%d).sql \
  --env <env>
```

### Backup Schedule Recommendation

| Backup Type | Frequency | Retention |
|---|---|---|
| D1 Time Travel | Continuous (automatic) | 30 days |
| Manual SQL export | Weekly (production), on-demand (staging) | 90 days minimum |
| Pre-migration snapshot | Before every migration | Until migration is verified stable |

### Pre-Migration Backup

Capture a D1 Time Travel bookmark before applying schema migrations in production. Run these commands from `apps/api`:

```bash
bunx wrangler d1 time-travel info DB --env production --json
bun run db:migrate:remote --env production
```

#### Automated CI recovery point

Both deployment workflows require a valid D1 Time Travel bookmark before applying migrations. The `<env>-d1-bookmark` artifact contains the recovery reference. The recovery point, migration preview, and migration apply all use the `DB` binding for the selected Wrangler environment. The bookmark can restore data within the [D1 Time Travel retention window](https://developers.cloudflare.com/d1/reference/time-travel/). Keep longer-lived SQL exports in access-controlled backup storage.

### Migration Classification Gate

Before either workflow applies anything, it lists pending migrations from the
live `d1_migrations` table (filename is the identity) and runs them through the
unit-tested classifier:

```bash
bun scripts/classify-migrations.ts \
  --pending pending-migrations.json \
  --migrations-dir apps/api/drizzle/migrations \
  --out migration-classification.json
```

Verdicts: exit `0` all additive (auto-apply), `1` at least one destructive
(halt), `2` input error or unparseable SQL (halt, fail closed). A file is
destructive when it contains `TRUNCATE`, any `DELETE`, `UPDATE` without a real
`WHERE` (a wholly tautological `WHERE 1 = 1` / `WHERE true` counts as absent),
`DROP TABLE|INDEX|VIEW|TRIGGER|COLUMN` anywhere in a statement, `ALTER TABLE ...
DROP|RENAME`, `INSERT OR REPLACE`, `ON CONFLICT ... DO UPDATE`, or a
`CREATE UNIQUE INDEX` targeting a table the file does not create. All four SQLite identifier forms
(bare, `"double"`, `[bracket]`, `` `backtick` ``) are understood, and this repo's
own migrations use backticks, so plain-regex scanning of raw text is not a
substitute. `UPDATE ... WHERE <predicate>` is reported as `review`, not blocked:
"guarded" means only that a non-tautological predicate is present, not that the
affected row count is small or that the predicate is correct.

Override path when a destructive migration is intentional (guarded table
rebuilds such as `0036_r2_gc_tenant_unique.sql` / `0037_dead_deliveries_tenant_id.sql`):
dispatch the workflow with `allow_destructive_migrations=true`. The environment
approval gate (`production` / `staging`) still has to be approved by a reviewer,
so the override is a two-person action, not a self-service bypass.

### Schema Changes: `db:generate` and the Hotfix Path

`bun run --filter edgecms-api db:generate` is available: the journal guard
(`apps/api/drizzle/check-migration-journal.mjs`) exits 0. The snapshot chain
was reconciled on 2026-12-11 — a bridge `0038_snapshot.json` (chained to the
0025 snapshot) describes the current TS schema, derived with drizzle-kit and
cross-checked against a DB built from all 43 migrations plus read-only live
staging/production dumps. The duplicate `0006_*` / `0033_*` numeric prefixes
are frozen exact sets (production `d1_migrations` records them by filename —
never rename them); the guard warns on those sets and hard-fails any new
duplicate prefix. Residual live drift deliberately not encoded in the
snapshot (legacy column defaults, two DB-only indexes, live-only auth objects
such as `session.mfaVerified`) is tracked separately in the guard header.
The journal describes every file on disk in filename order
(`bun scripts/rebase-migration-journal.ts`, idempotent).

For reverse or emergency changes, still ship a hand-written
`drizzle/migrations/00NN_<name>.sql` plus a journal entry appended by
`rebase-migration-journal.ts`; the deploy workflows apply by filename and never
read the journal. The journal entry must carry `breakpoints: true` and keep tag
order equal to filename sort order, otherwise
`scripts/migration-journal-parity.test.ts` (run by `bun run check:tests`) fails.
The full procedure, including the SQLite conditional-DDL trap, is the
**EMERGENCY HOTFIX PATH** at the top of
`apps/api/drizzle/check-migration-journal.mjs`.

### Migration Rollback Semantics

`wrangler d1 migrations apply` is **forward-only**: it applies unapplied files in
filename order and records them in `d1_migrations` by filename. There is no
un-apply. "Rolling back" a schema change therefore means shipping a *new*
higher-numbered migration via the hotfix path above — and that file will be run
alongside every other pending file, so check
`bunx wrangler d1 migrations list DB --env <env> --remote` first.

Two operational consequences worth knowing here:

- A reverse migration containing `DROP COLUMN` / `DROP TABLE` / `ALTER … RENAME` /
  an unguarded `UPDATE` or `DELETE` is classified **destructive** by the gate above
  and halts the release; overriding takes
  `allow_destructive_migrations=true` plus environment approval.
- Once a file is in `d1_migrations` it never runs again, so a one-shot data
  migration such as `0033_tenant_columns_backfill.sql` cannot re-heal rows written
  by a rolled-back Worker. Recover by deliberately re-running its idempotent
  `WHERE "tenant_id" IS NULL` statements with
  `bunx wrangler d1 execute DB --env <env> --remote --file=…`, not by re-applying
  the migration. See
  [Deployment Runbook — Rolled-Back Worker vs. New Schema](./deployment-runbook.md#rolled-back-worker-vs-new-schema-the-0033-class).

## Rate Limit Tuning

EdgeCMS enforces rate limits in the application (`apps/api/src/auth/rate-limit.middleware.ts`). Cloudflare WAF rules are an additional edge layer only. They are not the source of truth, so keep WAF thresholds consistent with the application policies below.

### Default Rate Limits

| Route Pattern | Limit | Window | Action |
|---|---|---|---|
| `/api/auth/*` | 30 requests | 60 seconds | 429 response |
| `/api/tenants/*/public/*` (public reads) | 300 requests | 60 seconds | 429 response |
| `/api/tenants/*/admin/*` and admin mutations | 60 requests | 60 seconds | 429 response |
| All other routes (default) | 120 requests | 60 seconds | 429 response |

### Adjusting Rate Limits

Rate limits are configured either at the application level or through Cloudflare's WAF Rate Limiting Rules in the dashboard:

1. Navigate to the Cloudflare dashboard for your zone.
2. Go to Security > WAF > Rate limiting rules.
3. Edit or create rules matching the route patterns above.
4. Adjust the threshold, window, and mitigation action as needed.

### Monitoring Rate Limit Events

Check rate-limited requests in real-time:

```bash
wrangler tail --env <env> --status error --search "429"
```

Review aggregate metrics in the Cloudflare dashboard under Workers > Analytics.

## Cache Invalidation Procedures

EdgeCMS uses a KV namespace (`CACHE` binding) for caching public API responses and computed data.

### Invalidating a Specific Cache Key

```bash
# Delete a specific key from the cache
wrangler kv key delete --binding CACHE "<cache-key>" --env <env>
```

Common cache key patterns:
- `tenant:<tenantSlug>:collection:<collectionSlug>:entries` -- entry list cache
- `tenant:<tenantSlug>:collection:<collectionSlug>:entry:<entrySlug>` -- single entry cache
- `tenant:<tenantSlug>:collections` -- collection list cache

### Bulk Cache Purge

To clear all cached data for an environment:

```bash
# List all keys (paginated)
wrangler kv key list --binding CACHE --env <env>

# Delete keys matching a pattern (requires scripting)
wrangler kv key list --binding CACHE --env <env> --prefix "tenant:my-tenant:" \
  | jq -r '.[].name' \
  | while read key; do
      wrangler kv key delete --binding CACHE "$key" --env <env>
    done
```

### When to Invalidate Cache

Cache should be invalidated when:
- Schema changes are deployed that alter response shapes
- Data corrections are made directly in D1 (bypassing the API)
- Stale data is reported by users
- After a database restore from Time Travel or backup

The API automatically invalidates relevant cache entries on write operations (create, update, delete) during normal operation.

## Webhook Delivery Monitoring

EdgeCMS uses a Cloudflare Queue (`WEBHOOK_QUEUE` binding) for reliable webhook delivery.

### Queue Configuration

| Setting | Value |
|---|---|
| Queue name | `edgecms-webhook-queue-<env>` |
| Max batch size | 10 |
| Max batch timeout | 5 seconds |
| Max retries | 5 |

### Monitoring Queue Health

#### Dashboard

1. Go to the Cloudflare dashboard.
2. Navigate to Workers > Queues.
3. Select `edgecms-webhook-queue-<env>`.
4. Review metrics: messages produced, consumed, retried, and dead-lettered.

#### CLI

```bash
# View queue details
wrangler queues info edgecms-webhook-queue-<env>
```

### Delivery Failures

EdgeCMS records exhausted deliveries in D1 for admin redrive. When the Worker keeps asking Cloudflare to retry, such as during a D1 outage, Cloudflare moves the message to `edgecms-webhook-dlq-<env>` after five retries. Monitor that queue and recover messages within the four-day retention window for a dead-letter queue without a consumer. [Cloudflare Dead Letter Queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)

#### Diagnosing Failures

1. Check Worker logs for webhook consumer errors:
   ```bash
   wrangler tail --env <env> --search "webhook"
   ```

2. Common failure causes:
   - **Target endpoint unreachable** -- the receiving server is down or returning 5xx
   - **TLS errors** -- the receiving server has an invalid or expired certificate
   - **Timeout** -- the receiving server takes too long to respond
   - **Payload too large** -- webhook body exceeds the target server's limit

3. Review dead-lettered messages in the Cloudflare Queues dashboard for messages that exceeded retry attempts.

#### Reprocessing Failed Webhooks

After fixing the underlying delivery error, a tenant administrator can re-enqueue a batch of failed deliveries recorded in D1:

```bash
curl -X POST https://<your-domain>/api/tenants/<slug>/api/admin/webhooks/dead-letter/redrive \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"limit": 20}'
```

Recover Cloudflare platform dead-letter messages through a Cloudflare queue consumer. The D1 redrive endpoint processes records written by EdgeCMS. Resolve payload errors before retrying, since the individual queue message limit is 128,000 bytes.

### Webhook Delivery SLA

| Metric | Target |
|---|---|
| First delivery attempt | Within 10 seconds of event |
| Successful delivery (within retries) | 99.5% |
| Max delivery latency (5 retries) | ~5 minutes |

Monitor these metrics through Cloudflare Queue analytics and set up alerts for sustained increases in retry rates or dead-letter volume.

### Launch Success Metrics

For the `0.1.0` launch, treat the release as healthy only when these pilot metrics pass:

| Metric | Target |
|---|---|
| First publish | A seeded user can publish one entry successfully |
| Public API read | The published entry is readable through tenant public API |
| Media workflow | A seeded user can upload media and retrieve it from the media list |

Use `STAGING_URL=https://<worker-url> bun run smoke:e2e:staging -- --live-persisted` with seeded staging credentials to verify these metrics before production.
