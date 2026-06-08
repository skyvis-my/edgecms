# EdgeCMS Quickstart

This guide takes a new developer from checkout to first published content read through the public API.

## Prerequisites

- Bun `1.3.x`
- Cloudflare Wrangler access for local Worker and D1 commands
- Repo checkout at the project root

Check tool availability:

```bash
bun --version
bunx wrangler --version
```

## Install

```bash
bun install
```

Self-check:

```bash
bun run check:merge-markers
```

Expected: command exits `0`.

## Start Local Services

Use two terminals:

```bash
bun run dev:api
```

```bash
bun run dev:admin
```

Local URLs:

- API: `http://localhost:8787`
- Admin: `http://localhost:5173`

Automated live health check:

```bash
bun run smoke:e2e:local-live
```

Expected: wrapper starts local API/admin processes and runs live API smoke checks.

Run this from a clean terminal when `localhost:8787` is free. Keep the manual dev terminals for browsing the app.

## Seed Smoke Data

Seed local D1 with the smoke admin, tenant, and collection:

```bash
bun run db:seed:smoke
```

Default seed values:

- Admin email: `smoke.admin@example.com`
- Admin password: `SmokePassw0rd!`
- Tenant slug: `smoke`
- Collection slug: `smoke-posts`

Override values when needed:

```bash
bun run db:seed:smoke -- --tenant-slug demo --collection-slug posts
```

Expected: output includes `Smoke seed applied.` and prints the tenant and collection slugs.

## Run Smoke Checks

Mocked admin smoke:

```bash
bun run smoke:e2e:local
```

Expected: Playwright PRD smoke passes against mocked backend responses.

Live persisted smoke after seed:

```bash
E2E_ADMIN_EMAIL=smoke.admin@example.com \
E2E_ADMIN_PASSWORD='SmokePassw0rd!' \
E2E_TENANT_SLUG=smoke \
E2E_COLLECTION_SLUG=smoke-posts \
bun run smoke:e2e:local-live -- --live-persisted
```

Expected: smoke publishes first content, reads it through the public API, and verifies media upload.

## Public Delivery Model

Public reads use tenant-scoped routes. Current live persisted smoke verifies:

```text
/api/tenants/:tenantSlug/api/public/:collectionSlug/:entrySlug
```

Mocked admin smoke also covers the legacy PRD route:

```text
/api/tenants/:tenantSlug/public/:collectionSlug/:entrySlug
```

Use tenant slugs in client examples. Do not rely on admin-only collection or entry routes for public delivery.

Copy/paste local read shape after live smoke creates published content:

```bash
curl http://localhost:8787/api/tenants/smoke/api/public/smoke-posts/<entry-slug>
```

Expected public read headers include `Cache-Control`, `CDN-Cache-Control`, and `Cache-Tag`. Public misses and invalid filters return `no-store`.

Draft content is not readable from public routes. `filter[status]=published` is allowed for explicit public list checks; `filter[status]=draft` returns a validation error instead of querying draft snapshots.

## Revalidation Setup

Create frontend revalidation webhooks with HTTPS destinations only. For local testing, use a public HTTPS tunnel and set `WEBHOOK_ALLOWED_HOSTS` to the exact host or parent domain you expect.

Use webhook dry-run first to validate tenant scope, destination policy, and signing without sending an outbound request. Then publish an entry and confirm the frontend handler receives an `entry.published` event with `data.metadata.revalidate.paths` or `data.metadata.revalidate.tags`.

## Quality Gate

Run the full local gate before merge:

```bash
bun run check:all
```

For release candidates:

```bash
bun run check:release
```

`check:release` can fail when Cloudflare staging or production binding IDs are still placeholders. Treat that as an operator setup blocker, not a quickstart failure.

## Private Starter CLI

`packages/create-app` contains a private workspace `create-edgecms-app` CLI for local starter proof. It is not published to npm or installable outside this repo yet. `templates/starter/README.md` remains the acceptance checklist before any external install path is claimed.

## Starter Gap Checklist

Before extracting a future starter or `create-edgecms-app`, this path should prove:

- Local install succeeds.
- API and admin start locally.
- Smoke seed creates admin user, tenant, and collection.
- Live persisted smoke creates and publishes content.
- Public API read returns the published entry.
- Media upload smoke passes.
- One trusted plugin appears in the admin plugin panel.

Current known gap: the seed script does not create an asset or plugin state by itself; live smoke and admin plugin checks cover those surfaces separately.

## Next Docs

- Plugin SDK: `docs/public/plugin-sdk.md`
- Sample plugins: `docs/public/sample-plugins.md`
- Starter template checklist: `templates/starter/README.md`
- Cloudflare operations: `docs/operations-guide.md`
- Deployment: `docs/deployment-runbook.md`
