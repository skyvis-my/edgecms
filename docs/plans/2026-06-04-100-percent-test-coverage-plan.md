# 100% Test Coverage Plan

Date: 2026-06-04

## Goal

Drive EdgeCMS toward 100% meaningful automated coverage while preserving release confidence. The target command is:

```bash
bun run check:coverage:100
```

This command is intentionally strict and currently fails. Work should ratchet `bun run check:coverage` upward after each slice until it can be replaced by the strict 100% gate.

## Current Baseline

Latest generated LCOV gate:

| Workspace | Lines | Functions | Branches |
| --- | ---: | ---: | ---: |
| API | 74.36% | 81.07% | 100% |
| Admin | 50.04% | 59.22% | 100% |

Current ratchet gate:

```bash
bun run check:coverage
```

Current strict gate:

```bash
bun run check:coverage:100
```

## Coverage Principles

- Test user-visible behavior, API contracts, DB state, emitted side effects, and tenant/security boundaries.
- Do not add coverage-only tests that only execute lines without assertions.
- Keep exhaustive permutations in unit and integration tests; keep E2E smoke focused on critical workflows.
- Do not count generated files, route manifests, decorative icons, schema-only constants, and test helpers as release-blocking coverage unless they contain behavior.
- Every critical bug fix must start with a failing regression test.
- Raise `check:coverage` thresholds only after coverage improves and all verification passes.

## Workstream 1: API Core CMS Behavior

### Target Files

- `apps/api/src/entries/entries.service.ts`
- `apps/api/src/entries/entries.repository.ts`
- `apps/api/src/public/public.service.ts`
- `apps/api/src/collections/schema-snapshots.repository.ts`

### Tests To Add

- Entry create/update/delete with tenant scoping.
- Draft, published, scheduled, unpublished, expired visibility.
- Locale fallback and missing-locale behavior.
- Collection lookup failure and invalid collection slug.
- Relation expansion and malformed relation input.
- Pagination, filters, sort, and empty results.
- Version conflict and invalid status transitions.
- Public read path for published vs draft/scheduled entries.

### Verification

```bash
bun test apps/api/src/tests/entries
bun test apps/api/src/tests/public
bun run --filter edgecms-api test:coverage
```

### Exit Criteria

- Entries service and repository have behavior tests for all public branches.
- Tenant isolation test exists for each read/write path.
- API line/function coverage increases materially before moving on.

## Workstream 2: API Auth, RBAC, Tenant Boundaries

### Target Files

- `apps/api/src/auth/rbac.controller.ts`
- `apps/api/src/auth/rbac.service.ts`
- `apps/api/src/auth/rbac.repository.ts`
- `apps/api/src/tenants/tenant.middleware.ts`
- `apps/api/src/tenants/tenants.controller.ts`

### Tests To Add

- Permission CRUD happy paths.
- Forbidden role changes and missing permission responses.
- Invalid role IDs, user IDs, tenant slugs, and request payloads.
- Super-admin vs tenant-admin access.
- Suspended tenant access behavior.
- Tenant context fallback and missing tenant header/path behavior.
- Error mapping for repository/service failures.

### Verification

```bash
bun test apps/api/src/tests/auth
bun test apps/api/src/tests/tenants
bun run --filter edgecms-api test:coverage
```

### Exit Criteria

- RBAC controller no longer appears as a 0-function gap.
- Auth and tenant-boundary branches have explicit assertions.

## Workstream 3: API Assets, Vector Search, Worker Bindings

### Target Files

- `apps/api/src/assets/assets.service.ts`
- `apps/api/src/assets/vector-search.ts`
- `apps/api/src/assets/assets.controller.ts`
- `apps/api/src/scheduling/scheduler.service.ts`
- `apps/api/src/sync/sync.repository.ts`

### Tests To Add

- Vectorize query happy path with tenant scope.
- Empty vector index and malformed vector response.
- Embedding/search failure fallback.
- Asset upload size and dimension limits per tenant.
- R2 cleanup success/failure paths.
- Scheduler transitions for publish/unpublish due, missed, and failed items.
- Sync repository upsert, conflict, delete, and empty-state behavior.

### Verification

```bash
bun test apps/api/src/tests/assets
bun test apps/api/src/tests/scheduling
bun test apps/api/src/tests/sync
bun run --filter edgecms-api test:coverage
```

### Exit Criteria

- Worker binding paths are covered by integration-style tests with mocked D1/R2/KV/Vectorize.
- Failure behavior is asserted, not only line-executed.

## Workstream 4: Admin Core CMS UI

### Target Files

- `apps/admin/src/features/assets/media-manager.tsx`
- `apps/admin/src/features/collections/components/field-editor.tsx`
- `apps/admin/src/features/entries/components/field-renderers/*`
- `apps/admin/src/features/entries/components/entry-form-schema.ts`

### Tests To Add

- Media manager load, filter, select, upload, delete, and upload failure states.
- Offline media queue pending/retry/error UI.
- Field editor add/remove/reorder fields.
- Field editor validation for duplicate keys, invalid keys, required labels, and unsupported field types.
- Entry field renderers for array, relation, select, date, rich text, media, boolean, number, and validation errors.
- Entry form save payload for nested arrays and localized fields.

### Verification

```bash
bun test apps/admin/src/features/assets
bun test apps/admin/src/features/collections
bun test apps/admin/src/features/entries
bun run --filter edgecms-admin test:coverage
```

### Exit Criteria

- Admin coverage gaps shift from core CMS flows to presentational-only components.
- Media and entry editing flows have behavior assertions for success and error states.

## Workstream 5: Admin API Hooks And Offline Mutations

### Target Files

- `apps/admin/src/features/tenants/api.ts`
- `apps/admin/src/features/webhooks/api.ts`
- `apps/admin/src/features/assets/api.ts`
- `apps/admin/src/features/versioning/api.ts`
- `apps/admin/src/features/sync/use-offline-mutation.ts`

### Tests To Add

- Query keys, enabled flags, stale times, and endpoint paths.
- Create/update/delete optimistic cache updates.
- Rollback restores list and detail snapshots.
- Mutation success invalidates correct queries.
- Offline result defaults for required fields.
- Webhook test delivery and delivery log query behavior.
- Tenant user add/update/remove edge cases and invalid role handling.

### Verification

```bash
bun test apps/admin/src/features/tenants
bun test apps/admin/src/features/webhooks
bun test apps/admin/src/features/sync
bun run --filter edgecms-admin test:coverage
```

### Exit Criteria

- Admin API hook modules are above 95% line/function coverage or have documented exclusions for generated/unreachable cases.

## Workstream 6: Coverage Exclusions And Generated Code

### Candidate Non-Blocking Files

- `apps/admin/src/routeTree.gen.ts`
- `apps/admin/src/assets/custom/icon-*.tsx`
- Shadcn wrapper components that only forward props.
- Schema-only files with no runtime branches.
- Test setup utilities.

### Rules

- Exclude only after a reviewer confirms the file has no product behavior.
- Prefer file-level exclusion config/reporting over inline ignore comments.
- Do not exclude auth, tenant isolation, publishing, assets, AI imports, Worker bindings, migrations, or public routes.

### Verification

```bash
bun run check:coverage
bun run check:coverage:100
```

### Exit Criteria

- Strict 100% target is meaningful because non-behavior files are accounted for.
- Exclusions are documented in this plan or a follow-up coverage policy.

## Workstream 7: E2E Smoke And Live Integration

### Target Files

- `apps/admin/e2e/prd-smoke.spec.ts`
- `apps/admin/e2e/live-api.integration.spec.ts`
- `apps/admin/e2e/smoke-guards.ts`

### Tests To Add

- Real API smoke for tenant health and auth bootstrap.
- Admin route smoke for each core tenant area.
- Publish lifecycle smoke: create draft, schedule, publish visibility, unpublish visibility.
- Media upload smoke with fixture asset and nested folder.
- Permission smoke for forbidden tenant route.
- Offline queue replay smoke with deterministic IndexedDB state.

### Verification

```bash
bun run smoke:e2e:local
bun run smoke:e2e:local-live
bun run smoke:e2e:staging
```

### Exit Criteria

- E2E validates release-critical workflows without trying to replace unit/integration coverage.
- Remote smoke blocks staging/prod release when health or critical route coverage fails.

## Ratchet Sequence

1. Run `bun run check:coverage` and save baseline.
2. Pick one workstream and add behavior tests only for that surface.
3. Run targeted tests for the workstream.
4. Run workspace coverage.
5. Increase `check:coverage` thresholds if the new floor is stable.
6. Run `bun run check:tests`, `bun run check:coverage`, and relevant smoke command.
7. Repeat until `bun run check:coverage:100` passes.

## Suggested Agent Team Split

- API entries agent: owns Workstream 1 only.
- API security/tenant agent: owns Workstream 2 only.
- API assets/worker agent: owns Workstream 3 only.
- Admin CMS UI agent: owns Workstream 4 only.
- Admin offline/API hooks agent: owns Workstream 5 only.
- Skeptic agent: reviews tests for coverage gaming, fake assertions, flake risk, and missing tenant/security edge cases.

Agents must not share write sets. Each agent must report changed files, targeted commands, coverage delta, and unresolved gaps.

## Done Definition

- `bun run check:coverage:100` passes.
- `bun run check:tests` passes.
- `bun run check:all` passes.
- `bun run smoke:e2e:local` passes.
- `bun run smoke:e2e:local-live` passes before release.
- `bun run smoke:e2e:staging` passes before production release.
- Every exclusion is documented and limited to non-behavior code.
