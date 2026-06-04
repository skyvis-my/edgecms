# T012 Staging Secret Setup Receipt

Date: 2026-06-03

Result: configured for CMS-core staging

Action:

- Used Wrangler against staging Worker `edgecms-api-staging`.
- No production action taken.
- No secret values recorded in this receipt.

Secrets set by name:

- `BETTER_AUTH_SECRET`
- `JWT_HS256_SECRET`
- `CLOUDFLARE_ACCOUNT_ID`
- `SUPER_ADMIN_EMAILS`
- `BASE_URL`
- `CORS_ALLOWED_ORIGINS`

Generated staging-only values:

- `BETTER_AUTH_SECRET`
- `JWT_HS256_SECRET`

Known non-secret values used:

- `CLOUDFLARE_ACCOUNT_ID`: `4d2ebaa1400c22bbc9d6ac132a982ace`
- `SUPER_ADMIN_EMAILS`: `nfcheong@alphareds.com`
- `BASE_URL`: `https://edgecms-api-staging.alphareds.workers.dev`
- `CORS_ALLOWED_ORIGINS`: `https://edgecms-api-staging.alphareds.workers.dev`

Unresolved:

- `CF_API_TOKEN` was not set because CMS-core staging does not require runtime Cloudflare AI/vector calls. It remains post-launch/optional.
- `BETTER_AUTH_SECRET` initially could not be set because Cloudflare reported the binding name already in use.
- Read-only version metadata showed the previous staging Worker had `BETTER_AUTH_SECRET` as a plain-text binding from an earlier deploy. That value was not copied into this receipt.
- A temporary staging-only deploy with the startup secret check bypassed removed the plain-text binding.
- `BETTER_AUTH_SECRET` was then set via `wrangler secret put`.
- The startup secret check was restored and staging was redeployed successfully.

Verification:

- `wrangler secret list --env staging` shows all CMS-core required secret names.
- `GET https://edgecms-api-staging.alphareds.workers.dev/api/health` returns 200.
- Staging migration check returned no pending migrations.
- Staging deploy with restored `BETTER_AUTH_SECRET` startup validation succeeded.
- Deployed staging URL: `https://edgecms-api-staging.alphareds.workers.dev`.
- Remote PRD smoke command passed.
- Live API health Playwright check passed against deployed staging.
- Direct endpoint smoke:
  - `/api/health`: 200 JSON.
  - `/`: 200 HTML.
  - `/tenants/acme/collections`: 200 HTML SPA fallback.

Next actions:

1. Isolate CMS-core RC from post-launch AI/import changes before production.
2. Confirm production secret values and rollback owner before any production action.
