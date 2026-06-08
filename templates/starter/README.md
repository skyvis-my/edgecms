# EdgeCMS Starter Template

This directory is the acceptance checklist for the private workspace `create-edgecms-app` package. It is not an externally installable starter yet.

Keep this template lightweight while proving the local path: install, run API/admin, seed smoke fixture data, publish content, read through public delivery, upload media, and inspect trusted plugin status.

## Starter Promise

A real starter is ready only when a new developer can run one local CMS in one sitting and answer these questions without reading internals:

- Which command installs dependencies?
- Which command starts the API?
- Which command starts the admin?
- Which command seeds usable smoke data?
- Which route proves public delivery?
- Which smoke check proves publish, public read, and media upload?
- Where does plugin status appear?

## Current Source Of Truth

- Root quickstart: `../../docs/public/quickstart.md`
- Public API docs: `../../docs/public/public-api.md`
- Frontend integration docs: `../../docs/public/frontend-integration.md`
- Plugin SDK docs: `../../docs/public/plugin-sdk.md`
- Sample plugin docs: `../../docs/public/sample-plugins.md`
- Root package scripts: `../../package.json`
- Starter env example: `.env.example`

Do not duplicate full app code here. Keep starter files limited to first-run proof.

## Required Starter Contents

This template includes:

- Minimal `apps/admin` and `apps/api` workspace shape.
- `package.json` scripts matching first-run command names.
- Copy-safe `.env.example` values.
- Local `bun run seed:smoke` command for one tenant, collection, published entry, media fixture, and trusted plugin status fixture.
- Offline `bun run smoke` check that fails clearly when setup is incomplete.

Do not add:

- Public or npm-installable `create-edgecms-app` command docs.
- Marketplace, runtime plugin upload, or sandboxing promises.
- Generic CMS examples that do not hit EdgeCMS routes.
- Extra config layers not needed for first local run.

## Acceptance Checklist

Run from repo root before extracting a starter:

```bash
bun install
bun run check:merge-markers
bun run seed:smoke
bun run smoke
bun run validate
```

Start local dev services for manual acceptance:

```bash
bun run dev:api
bun run dev:admin
```

Run this for live local API/admin coverage:

```bash
E2E_ADMIN_EMAIL=smoke.admin@example.com \
E2E_ADMIN_PASSWORD='SmokePassw0rd!' \
E2E_TENANT_SLUG=smoke \
E2E_COLLECTION_SLUG=smoke-posts \
bun run smoke:e2e:local-live -- --live-persisted
```

Expected starter-level proof:

- Install exits `0`.
- Merge-marker check exits `0`.
- API starts on `http://localhost:8787`.
- Admin starts on `http://localhost:5173`.
- Smoke seed prints `Smoke seed applied.`
- Starter smoke exits `0`.
- Smoke fixture includes one tenant, collection, published entry, media fixture, and trusted plugin status.

## Current Gap Register

| Surface | Current status | Starter requirement |
| --- | --- | --- |
| Install | Real root script exists: `bun install` | Keep same package manager and engine constraints |
| API dev | Real root script exists: `bun run dev:api` | Keep same command name |
| Admin dev | Real root script exists: `bun run dev:admin` | Keep same command name |
| Smoke seed | `bun run seed:smoke` writes local seed proof from fixture data | Wire real API seeding later |
| Public read | API workspace advertises local public route shape | Include copy/paste fetch example later |
| Media upload | Tiny media fixture is bundled | Wire real upload later |
| Plugin status | Trusted plugin status fixture is bundled | Wire real admin status panel later |
| Env example | `.env.example` lists local, auth, tenant, public, and AI placeholders | Keep values non-secret and copy/paste safe |

## Done Definition

This directory remains private workspace proof until `docs/public/quickstart.md` passes as written on a clean checkout and release approval allows public package docs.
