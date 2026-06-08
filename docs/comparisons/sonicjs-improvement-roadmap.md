# EdgeCMS Improvement Roadmap vs SonicJS

Last reviewed: 2026-06-07

## Baseline

SonicJS has a strong open-source distribution surface: a published core package, a create-app package, a starter template, example plugins, and docs around extension workflows. EdgeCMS is stronger as an edge-native production CMS: Cloudflare Worker runtime, D1/KV/R2/Queues/Durable Objects bindings, tenant-aware public delivery, AI command workflows, release checks, and broader local smoke coverage.

The right move is not to copy SonicJS framework choices. Keep EdgeCMS on Elysia, Eden, Drizzle, Bun, and Cloudflare Workers. Copy the parts that make SonicJS easier to adopt, extend, and validate.

## Priority 1: Developer Onboarding

Goal: a new developer can create content locally and understand the public delivery model in one sitting.

Work:

- Expand README positioning and link public docs.
- Keep `docs/public/quickstart.md` as the operator path from install to local CMS.
- Keep `templates/starter` as the acceptance checklist for a future `create-edgecms-app` package.
- Add a demo tenant seed that exercises collections, entries, assets, public reads, and plugin status.

Verification:

- `bun install`
- `bun run dev:api`
- `bun run dev:admin`
- `bun run db:seed:smoke`
- `bun run smoke:e2e:local`

## Priority 2: Plugin SDK

Goal: plugin authors can build against a documented, safe contract instead of reverse-engineering `apps/api/src/plugins`.

Current local surface:

- `apps/api/src/plugins/plugin-hooks.ts`
- `apps/api/src/plugins/plugin-registry.ts`
- `apps/api/src/plugins/plugin-loader.ts`
- `apps/api/src/plugins/trusted-plugin-catalog.ts`
- `apps/api/src/plugins/plugins.controller.ts`
- `apps/admin/src/features/plugins`

Work:

- Treat trusted catalog plugins as the initial SDK boundary.
- Publish docs for manifests, trusted definitions, hooks, AI tools, routes, fields, and admin menu items.
- Maintain `@edgecms/plugin-sdk` as the type-only authoring surface.
- Add example plugins that prove the contract.
- Later: add helper builders and plugin test utilities to `@edgecms/plugin-sdk`.

Verification:

- Unit tests for trusted/blocked plugin loading.
- Admin plugin panel tests for loaded, disabled, and blocked plugins.
- API tests for plugin health routes and hook execution timeout behavior.

## Priority 3: Example Plugins

Goal: prove extension boundaries with real but small examples.

Initial examples:

- Audit Trace: command lifecycle hooks and operational status.
- SEO Metadata: custom field, AI tool, admin menu, health route.
- Form Capture: deferred public POST route once a safe public plugin route namespace exists.
- Preview Revalidation: webhook route for Next.js or Astro preview cache refresh.

Verification:

- Each plugin has one load test, one blocked/safety test, and one public behavior test.
- No plugin can register routes outside allowed `/api/admin/plugins/*` until a safe public plugin route namespace exists.

## Priority 4: Public Delivery DX

Goal: frontend integrators can consume content without learning admin internals.

Work:

- Keep `docs/public/public-api.md` as the public API guide with tenant slug, locale, draft/preview, cache behavior, and error shape.
- Keep `docs/public/frontend-integration.md` as the example set for Next.js, Astro, and plain fetch.
- Add docs for webhook-driven revalidation.
- Later: publish a small typed client package once the route contract is stable.

Verification:

- Public route tests for tenant isolation and cache headers.
- Smoke script that creates content, publishes it, and fetches it through the public API.

## Priority 5: Public Documentation Shape

Goal: separate adoption docs from internal release receipts.

Work:

- Keep internal plans under `docs/plans`, `docs/goals`, and `docs/reviews`.
- Keep public-facing docs under `docs/public`.
- Keep `docs/public/README.md` as the public docs index.
- Avoid moving old receipts until replacement public docs exist.

Verification:

- README links resolve.
- Public docs reference real commands, env vars, files, and route surfaces.

## Priority 6: Performance Proof

Goal: back edge-performance claims with repeatable public-read timings instead of marketing-only language.

Current local surface:

- `bun run perf:public-read:local -- --path /api/tenants/<tenantSlug>/public/<collectionSlug>/<entrySlug>`
- `EDGE_CMS_URL=https://<deployed-worker> bun run perf:public-read:remote -- --path /api/tenants/<tenantSlug>/public/<collectionSlug>/<entrySlug>`

Rules:

- Keep local proof and deployed proof separate in reports.
- `check:release` verifies perf command wiring only. It does not call local or deployed endpoints.
- Deployed proof requires operator-provided URL and a published public-read path.

## Deferred

- Marketplace UI.
- NPM publishing automation.
- Full `create-edgecms-app` CLI.
- Third-party untrusted plugin sandboxing.
- Runtime plugin uploads.

These are high-leverage only after the trusted plugin contract and starter docs are stable.
