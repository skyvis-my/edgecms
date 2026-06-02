# T003 Cloudflare Resource Proof Receipt

Date: 2026-06-02

Result: blocked

Decision: NO-GO for Cloudflare readiness.

## Read-Only Commands

- `bunx wrangler deployments list --env staging --config apps/api/wrangler.toml`
- `bunx wrangler deployments list --env production --config apps/api/wrangler.toml`
- `CLOUDFLARE_ACCOUNT_ID=4d2ebaa1400c22bbc9d6ac132a982ace bunx wrangler d1 list --json --config apps/api/wrangler.toml`
- `CLOUDFLARE_ACCOUNT_ID=4d2ebaa1400c22bbc9d6ac132a982ace bunx wrangler kv namespace list --config apps/api/wrangler.toml`
- `CLOUDFLARE_ACCOUNT_ID=4d2ebaa1400c22bbc9d6ac132a982ace bunx wrangler r2 bucket list --config apps/api/wrangler.toml`
- `CLOUDFLARE_ACCOUNT_ID=4d2ebaa1400c22bbc9d6ac132a982ace bunx wrangler queues list --config apps/api/wrangler.toml`
- `CLOUDFLARE_ACCOUNT_ID=4d2ebaa1400c22bbc9d6ac132a982ace bunx wrangler vectorize list --config apps/api/wrangler.toml`
- `bunx wrangler secret list --env staging --config apps/api/wrangler.toml`
- `bunx wrangler secret list --env production --config apps/api/wrangler.toml`

No secret values were read.

## Evidence

- `apps/api/wrangler.toml` still has placeholder binding IDs:
  - staging D1: `STAGING_DATABASE_ID`
  - staging KV: `STAGING_KV_NAMESPACE_ID`
  - production D1: `PRODUCTION_DATABASE_ID`
  - production KV: `PRODUCTION_KV_NAMESPACE_ID`
- Staging Worker `edgecms-api-staging` does not exist on account `4d2ebaa1400c22bbc9d6ac132a982ace`.
- Production Worker `edgecms-api-production` does not exist on account `4d2ebaa1400c22bbc9d6ac132a982ace`.
- Secret-name listing failed for both staging and production because the Workers do not exist.
- D1 list on the pinned account returned 11 databases, including base `edgecms-db:c428802d-3272-4cb0-a1f4-4b0a41cdae05`, but no `edgecms-db-staging` or `edgecms-db-production`.
- Expected staging/production R2 buckets were not matched:
  - `edgecms-media-staging`
  - `edgecms-media-production`
- Expected staging/production queues were not matched:
  - `edgecms-webhook-queue-staging`
  - `edgecms-webhook-queue-production`
- Expected staging/production Vectorize indexes were not matched:
  - `edgecms-assets-vectors-staging`
  - `edgecms-assets-vectors-production`

## Required Operator Actions

1. Confirm correct Cloudflare account for EdgeCMS staging and production.
2. Create or identify staging and production Workers.
3. Create or identify staging and production D1 databases and KV namespaces, then provide non-secret IDs.
4. Create or identify staging and production R2 buckets, queues, and Vectorize indexes.
5. Set required secret names for both environments after Workers exist, without exposing secret values.
6. Rerun `bun run check:release` after approved IDs replace placeholders.
