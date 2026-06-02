# SonicJS Learnings: Remaining Implementation Plan

## Goal

Apply the remaining high-confidence lessons from SonicJS without copying its architecture wholesale. Keep EdgeCMS tenant isolation, Cloudflare Worker limits, typed Elysia contracts, and current admin UX patterns intact.

## Current Baseline

Already implemented:

- Signed server-minted CSRF tokens.
- Admin/public CORS split and HSTS config checks.
- Route security manifest scaffold.
- Public query filter validation and cache key coverage.
- Trusted plugin catalog metadata and admin menu descriptors.
- Admin Content Models hub and tenant Plugins route.
- Rate-limit policy buckets for auth, CSRF, admin mutations, AI commands, and public reads.
- Optional remote Playwright smoke via `BASE_URL`.

Known release blockers before broader feature work:

- `bun run check:all` fails in the full API test suite. Current failures include sync tests and same-process benchmark mock contamination.
- Browser/E2E coverage for tenant Plugins route and signed CSRF mutation flow is still missing.
- Route manifest security expectations are derived in test code, but not yet compared against the actual runtime classifiers.

## Execution Model

Use a 10-track team for discovery/review, then implement one bounded ticket at a time:

1. PM/Integrator: owns sequencing, dirty-tree hygiene, verification receipts.
2. Security Critic: CSRF, auth, CORS, rate-limit, route manifest gates.
3. Edge Perf Critic: Worker hot paths, cache churn, D1/R2/KV costs.
4. Data Critic: migrations, D1 schema, versioning, data-loss scenarios.
5. Release Critic: CI, deploy, env/wrangler drift, check-all status.
6. Backend Worker: API/controller/service/repository slices.
7. Admin Worker: routes, nav, forms, typed client, Playwright checks.
8. Test Worker: focused regression tests, fixtures, mock isolation.
9. SonicJS Scout: keeps reference lessons grounded in SonicJS behavior.
10. Skeptic: challenges scope creep, duplication, unsafe ports, missed invariants.

## Phase 0: Stabilize Release Gate

Objective: make `bun run check:all` trustworthy before feature expansion.

Allowed areas:

- API sync tests and sync service/controller files.
- Benchmark harness/test isolation files.
- Test setup utilities.

Tasks:

1. Reproduce full-suite failures with filtered commands and isolate whether each failure is order-dependent.
2. Fix same-process benchmark mock contamination so `api-hot-paths.bench.test.ts` passes both alone and inside `bun run test:api`.
3. Repair sync service/controller regressions or quarantine pre-existing failing assertions behind explicit follow-up only if code behavior is intentionally changed elsewhere.
4. Add a test-order guard if shared mocks or startup side effects can leak between files.

Verification:

- `bun run test:api`
- `bun run check:all`
- `bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts`

Stop if:

- Fix requires changing sync product behavior without a clear expected contract.
- Failure belongs to unrelated uncommitted user changes and cannot be isolated safely.

## Phase 1: Security Manifest Becomes Runtime Gate

Objective: turn the route security manifest from documentation into a drift detector.

Allowed areas:

- `apps/api/src/tests/benchmarks/api-route-manifest.ts`
- `apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts`
- `apps/api/src/auth/*`
- `apps/api/src/app.ts`

Tasks:

1. Export or mirror a tiny test-only classifier for CORS surface, CSRF requirement, and auth requirement.
2. Compare every manifest route against runtime `requiresCsrf`, `requiresAuthorizationCheck`, and CORS surface classification.
3. Add canonical tenant route cases for `/api/tenants/:slug/admin/*` and `/api/tenants/:slug/public/*`.
4. Add negative tests for unsafe admin mutations without CSRF, unauthenticated admin reads, and public reads without auth.

Verification:

- `bun test apps/api/src/tests/auth apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts apps/api/src/tests/main.test.ts`
- `bun run --filter edgecms-api typecheck`

Stop if:

- Runtime route classification conflicts with intended public API compatibility.

## Phase 2: Browser-Prove Admin Plugins And CSRF

Objective: prove the new admin UX and signed CSRF work through the browser, not only unit tests.

Allowed areas:

- `apps/admin/e2e/*`
- `apps/admin/src/features/plugins/*`
- `apps/admin/src/lib/eden-client.ts`
- minimal test fixtures/mocks.

Tasks:

1. Add Playwright coverage for tenant sidebar -> Plugins route.
2. Mock or run API path so a POST/PATCH admin request first fetches `/api/csrf`, then sends `x-csrf-token`.
3. Verify profile settings no longer shows plugin management.
4. Add `BASE_URL` remote smoke notes to deployment runbook if not already covered.

Verification:

- `bun run --filter edgecms-admin test`
- `bun run --filter edgecms-admin typecheck`
- Local Playwright smoke for the Plugins route when dev server is available.

Stop if:

- E2E needs real auth credentials not available locally. In that case, keep a mocked browser test plus manual verification checklist.

## Phase 3: Code-Managed Collection Registry

Objective: add SonicJS-style code-defined content models while preserving EdgeCMS DB-owned tenant runtime behavior.

Allowed areas:

- New `apps/api/src/collections/code-registry/*`
- `apps/api/src/collections/*`
- migrations only if schema needs source tracking.
- admin read-only badges for code-managed collections.

Design:

- Code-managed collections are seed/sync inputs, not direct runtime replacements.
- DB remains source of truth for tenant-scoped serving.
- Registry entries include `name`, `displayName`, fields, singleton flag, tenant scope policy, and lock metadata.
- Admin cannot delete or structurally mutate locked code-managed collections unless explicitly unlocked.

Tasks:

1. Add registry type and loader with no default collections.
2. Add sync service that upserts registered collections idempotently.
3. Track `managedBy: "db" | "code"` and optional `managedKey`.
4. Add admin badges and disable unsafe destructive actions for code-managed models.
5. Add drift report endpoint or CLI-friendly service function.

Verification:

- Unit tests for idempotent sync, drift detection, tenant isolation, locked mutations.
- Migration test if schema changes.
- Admin typecheck and focused UI tests.

Stop if:

- Current collection schema cannot represent lock/source metadata without migration risk. Split schema migration into separate ticket.

## Phase 4: Object And Blocks Field Types

Objective: add structured field types inspired by SonicJS while keeping entry data validation explicit and queryable.

Allowed areas:

- shared schema definitions.
- collection field validation.
- entry create/update validation.
- admin field editor.

Design:

- `object`: fixed nested fields.
- `blocks`: ordered array of discriminated block types.
- Store in existing JSON data initially unless query needs require indexing later.
- Validate at API boundary and service layer before persistence.

Tasks:

1. Extend field schema types and admin form controls.
2. Add validator for nested object and block payloads.
3. Add entry service tests for valid/invalid nested payloads.
4. Add admin field builder UI for minimal object/blocks config.
5. Add public API tests proving nested data serializes unchanged.

Verification:

- `bun test apps/api/src/tests/collections apps/api/src/tests/entries`
- `bun run --filter edgecms-admin test`
- `bun run check:types`

Stop if:

- Query/filter requirements for nested values are requested. That becomes a separate indexing/search design.

## Phase 5: Asset Usage Graph And Safe Cleanup

Objective: prevent unsafe asset deletion by tracking entry and field references.

Allowed areas:

- assets schema/repository/service.
- entries write paths where asset refs appear.
- admin asset detail/deletion UI.

Design:

- Build a usage table or derived index for `assetId -> entryId/fieldPath`.
- Entry writes update usage transactionally where possible.
- Delete becomes soft delete or blocked when references exist.
- Cleanup job removes unreferenced variants after grace period.

Tasks:

1. Define asset reference extraction for scalar, array, object, and future blocks.
2. Add usage repository and migration.
3. Update entry create/update/delete to refresh usage.
4. Add asset detail endpoint with usage list.
5. Add admin deletion warning/blocking UX.

Verification:

- Migration test.
- Entry write tests for usage refresh.
- Asset delete tests for referenced/unreferenced cases.
- Worker cost review for large entries.

Stop if:

- Existing entry writes do not have a single service path. First consolidate asset usage refresh behind the current write boundaries.

## Phase 6: Version Snapshot V1

Objective: make entry versions restore complete public-facing state, not partial diffs only.

Allowed areas:

- versioning schema/service/controller.
- entry write service hooks.
- admin version UI only after backend is stable.

Design:

- Store full version snapshot of entry `data`, locale state, publication state, and metadata needed for restore.
- Keep diff endpoints derived from snapshots.
- Rollback creates a new version; it does not mutate history.

Tasks:

1. Audit current version table and service contracts.
2. Add snapshot payload column if missing.
3. Write version on every relevant entry mutation.
4. Implement rollback-from-snapshot with authorization and CSRF coverage.
5. Add admin compare/restore polish after backend tests pass.

Verification:

- Version creation tests for create/update/publish/unpublish.
- Rollback tests proving new version is created.
- Public API test proving restored state is served.
- Migration test.

Stop if:

- Current version data is already production-populated and migration needs backfill. Split backfill plan first.

## Phase 7: Optional SonicJS-Inspired Plugin Expansion

Objective: allow trusted plugins to contribute admin views without weakening route security.

Allowed areas:

- plugin loader/catalog.
- admin plugin route registry.
- route manifest tests.

Tasks:

1. Add plugin capability flags: `adminMenu`, `apiRoutes`, `hooks`, `settingsSchema`.
2. Add plugin settings form from trusted schema only.
3. Add route manifest entries for plugin API routes.
4. Add audit log for plugin enable/disable/settings changes.

Verification:

- Plugin loader security tests.
- Controller tests.
- Admin plugin settings UI tests.

Stop if:

- Runtime-loaded plugin UI code is requested. That is out of scope unless separately sandboxed and threat-modeled.

## Final Completion Gate

The remaining SonicJS work is complete only when all are true:

- `bun run check:all` passes or all failures are documented as unrelated with owner-approved issue links.
- Signed CSRF is proven by browser/API integration, not just unit tests.
- Route security manifest fails on auth/CSRF/CORS drift.
- Code-managed collections have idempotent sync and safe admin lock behavior.
- Object/blocks fields validate at write time and serve through public API.
- Asset usage blocks unsafe deletion.
- Version rollback restores from complete snapshots and preserves history.
- Release critic and security critic have no High findings.
