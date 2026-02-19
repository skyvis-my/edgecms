# Research: PRD Gap and Test Audit

**Date:** 2026-02-17  
**Backend:** inline  
**Scope:** Compare current implementation against `PRD.md` v2.1 and verify current automated test coverage/execution status.

## Summary
The current branch is largely implemented and heavily tested. Full quality gates passed (`check:all`), and PRD smoke E2E passed. However, the code is not yet fully PRD-complete: key deltas remain around plugin extensibility/sandboxing, upload contract/limits, schema unification, and transactional guarantees.

## Verification Run
- `bun run check:all` -> pass (typecheck + API tests + admin tests + lint)
- API tests: 835 passed, 0 failed
- Admin tests: 362 passed, 0 failed
- `bun test packages/schemas/src/__tests__/commands.test.ts` -> pass
- `bun run --filter edgecms-admin test:e2e e2e/prd-smoke.spec.ts` -> 4 passed, 0 failed

## Key Files
| File | Purpose |
|------|---------|
| `PRD.md` | Product requirements baseline |
| `apps/api/src/app.ts` | Global app wiring, request tracing, plugin load point |
| `apps/api/src/public/public.controller.ts` | Public API and asset endpoints |
| `apps/api/src/assets/assets.controller.ts` | Admin upload contract |
| `apps/api/src/assets/assets.service.ts` | Image variant generation and asset persistence |
| `apps/api/src/commands/engine.ts` | Command execution and transaction semantics |
| `apps/api/src/collections/collections.service.ts` | Schema snapshot writes |
| `apps/api/src/sync/sync.service.ts` | Sync pull and schema snapshot propagation |
| `apps/api/src/observability/metrics.ts` | Metrics sink/storage model |
| `apps/admin/src/features/plugins` | Plugin UI surface |

## Findings

1. **Testing baseline is strong and currently green.**
   - Evidence: `check:all` passes with 0 type errors, 0 lint errors, and all API/Admin tests green.
   - Additional verification (outside `check:all`): schema package unit test and PRD smoke E2E both pass.

2. **Schema snapshot sync path is implemented and tested.**
   - Snapshot writes happen on collection create/update/delete: `apps/api/src/collections/collections.service.ts:239`, `apps/api/src/collections/collections.service.ts:322`, `apps/api/src/collections/collections.service.ts:344`.
   - Sync includes snapshots: `apps/api/src/sync/sync.service.ts:99`.
   - Tests exist: `apps/api/src/tests/collections/collections.service.test.ts:524`, `apps/api/src/tests/sync/schema-snapshot-sync.test.ts:18`.

3. **Plugin hooks in command/AI flows are implemented and tested, but plugin system is still partial vs PRD §16.**
   - Hook execution in command engine: `apps/api/src/commands/engine.ts:249`, `apps/api/src/commands/engine.ts:252`.
   - Hook execution in AI service: `apps/api/src/ai/ai.service.ts:119`.
   - Tests: `apps/api/src/tests/commands/engine.test.ts:152`, `apps/api/src/tests/ai/ai.service.test.ts:480`.
   - Remaining gaps:
     - Loader is manifest-hook registration only: `apps/api/src/plugins/plugin-loader.ts:10`.
     - App currently loads empty plugin list: `apps/api/src/app.ts:286`.
     - Admin plugin UI surface is effectively empty: `apps/admin/src/features/plugins` (empty directory).
     - No explicit sandboxing mechanism was found for plugin runtime.

4. **Asset pipeline coverage is strong, but upload contract and limits diverge from PRD §13/§14.**
   - Variant generation + negotiation tests exist: `apps/api/src/tests/assets/image-pipeline.test.ts:5`, `apps/api/src/tests/public/public.controller.test.ts:328`, `apps/admin/src/features/assets/media-optimizer.test.ts:82`.
   - Implementation mismatch:
     - Upload endpoint accepts JSON with `contentBase64` (not multipart): `apps/api/src/assets/assets.controller.ts:25`.
     - Service input is base64 payload oriented: `apps/api/src/assets/assets.service.ts:10`.
     - No explicit 10MB max upload enforcement found in controller/service.

5. **PRD transaction behavior is only partially met (non-atomic execution).**
   - Engine explicitly documents no full rollback on D1 transaction command failure: `apps/api/src/commands/engine.ts:453`.
   - This may diverge from expected “transaction” semantics for cross-collection operations in PRD §10/§12.

6. **Observability exists but remains lightweight vs PRD §22 expectations.**
   - Request ID header handling exists: `apps/api/src/app.ts:89`, `apps/api/src/app.ts:281`.
   - Metrics are in-memory counters with console sink: `apps/api/src/observability/metrics.ts:1`, `apps/api/src/observability/metrics.ts:4`.
   - Scheduler logs are mostly ad-hoc console errors: `apps/api/src/scheduling/publish-scheduler.do.ts:187`.
   - No persistent production telemetry sink is enforced in current code.

7. **Unified ArkType schema source is still split (PRD §19 partial).**
   - Shared package exists: `packages/schemas/src/commands.ts`.
   - API still relies on local duplicate schema set: `apps/api/src/shared/schemas/commands.ts` and imports throughout API.

## Recommendations
1. Align asset upload contract to PRD (`multipart/form-data`) and add hard 10MB enforcement + tests.
2. Complete plugin PRD parity: load configured manifests at runtime, add admin plugin management UI, and define sandboxing boundaries.
3. Decide and document transaction semantics: either implement true atomic behavior constraints or clarify PRD to match D1 best-effort semantics.
4. Consolidate API schema imports to `@edgecms/schemas` and phase out `apps/api/src/shared/schemas` duplication.
5. Extend observability to a production sink and add coverage for scheduler/sync/AI tracing assertions beyond in-memory counters.
6. Add schema package and PRD smoke E2E into `check:all` to keep this audit baseline continuously enforced.
