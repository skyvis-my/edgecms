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
- Add admin collection config export so visual schema modeling can be copied into TypeScript starter/plugin code.

Verification:

- `bun install`
- `bun run dev:api`
- `bun run dev:admin`
- `bun run db:seed:smoke`
- `bun run smoke:e2e:local`
- `bun test apps/admin/src/features/collections/components/collection-config-export.test.ts`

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

API format decision:

- EdgeCMS remains REST-first for public delivery.
- Strapi's REST/GraphQL ecosystem is a comparison strength, not a copied architecture decision.
- GraphQL remains deferred until generated schema, tenant isolation, cache behavior, auth, and client examples are designed and tested.
- No GraphQL parity claim is made by the REST public delivery docs or by the `/api/docs` plugin route.
- Do not claim Strapi-level API ecosystem parity until GraphQL or equivalent generated-client proof exists.

## Priority 4.5: Migration And Editorial Workflow Parity

Goal: make Strapi/SonicJS parity gaps explicit before implementation so docs do not imply completed features.

Current comparison:

- Strapi has mature migration and upgrade guides. EdgeCMS currently documents local Drizzle/D1 commands but does not have an adopter-facing migration playbook.
- SonicJS advertises draft-review-published-archived workflow, scheduling, versioning, auto-save, live preview, and duplication. EdgeCMS has public draft hiding and publishing proof, but broader editorial workflow parity remains future work.

Work:

- Add an EdgeCMS migration playbook covering D1 local/remote migration commands, rollback expectations, seed data boundaries, and release receipts.
- Add an editorial workflow plan for review states, archived state, scheduled unpublish, version restore, diff UI, auto-save, live preview, and duplication.
- Keep public docs clear that unsupported workflow states are not shipped yet.

Current proof added in the competitive loop:

- Shared schema validation for duplicate, autosave draft, preview token, review assignment, schedule window, version restore, and version diff requests.
- Public-read policy helper proving only `published` status is public-readable; archived/review/scheduled/draft remain non-public.
- Schedule conflict helper proving unpublish-at must be after publish-at.
- This is not full UI/API parity yet; it is the first safe contract layer before migrations and admin workflows.

Next access/media proof layer:

- Role/permission matrix and tenant-mutation helper tests document the current RBAC boundary before any generated RBAC UI claim.
- Content API token docs explicitly keep frontend tokens unsupported/server-only instead of implying Strapi-style token management.
- Media schema contracts cover alt text, captions, focal points, tenant upload policy, and public asset cache proof.
- Image transforms remain deferred until transform behavior, cost, cache keys, and tenant isolation have tests.

Public delivery proof layer:

- Locale fallback and locale completeness are schema-level contracts until admin locale matrix UI ships.
- Public filter allowlist is documented and tested so anonymous reads cannot probe arbitrary top-level columns or draft status.
- Revalidation payload contracts require frontend-facing paths or cache tags.
- Public-read performance remains split between local threshold proof and operator-provided deployed proof.
- `examples/public-fetch/plain-fetch.ts` is the minimal frontend sample; it is a tested helper, not a framework starter.

Plugin/release proof layer:

- Remote perf receipts require deployed URL, path, date/time, command, and p95 before any remote or cold-start claim.
- Trusted plugin manifest, hook-timeout, route-health, sample-plugin, SDK release gate, and admin panel state contracts are schema-tested.
- Existing plugin loader/admin tests prove fail-closed blocked plugins, hook timeout behavior, admin-only preview revalidation, and loaded/disabled/blocked panel data.
- Public plugin routes remain blocked by C072 until tenant/auth/cache route-prefix safety exists.

Ops/security proof layer:

- Smoke asset and trusted-plugin fixtures are schema-tested before expanding seed behavior.
- Admin onboarding, collection empty-state, and publish checklist behavior is captured as readiness contracts before broader UI work.
- Autosave conflict, audit redaction, rate-limit, security-header, and backup/export boundaries are documented in `docs/public/operations-security.md`.
- Security/header/backup claims remain local contract or docs proof until route tests and operator receipts exist.

Final loop proof layer:

- Collection import preview is non-destructive contract proof only; applying imported config still needs a future migration/import design.
- Data portability roadmap keeps JSON and TypeScript export/import-preview as target formats before destructive apply support. Import apply still needs schema, migration, tenant-isolation, rollback tests, and operator receipts before any parity claim.
- Agent repo map documents code surfaces and proof commands for future loop workers.
- Candidate validator fails under-100 ledgers unless `not_enough_evidence` is explicit.
- Former blocked rows are converted to safety-gate improvements: public plugin route, npm publish, and deployed proof stay disabled until their required tests/receipts exist.

Verification:

- Migration docs link real scripts and Wrangler commands.
- Editorial workflow changes require admin/API tests before any parity claim.
- Public route tests continue proving drafts and archived/unpublished content do not leak.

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
