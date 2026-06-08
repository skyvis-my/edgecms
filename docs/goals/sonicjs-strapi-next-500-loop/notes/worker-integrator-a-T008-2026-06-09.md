# Worker/Integrator A Preliminary Receipt - T008

Role: Worker/Integrator A
Task: T008
Result: blocked

Stop reason:
- `docs/goals/sonicjs-strapi-next-500-loop/state.yaml` has `active_task: T008`, but T008 has `allowed_files: []`.
- Worker contract requires known `allowed_files`, `verify`, and `stop_if` before implementation.
- User explicitly allowed inspect-only work plus this preliminary receipt when Judge `allowed_files` are unknown.

Observed task fields:
- board_path: `docs/goals/sonicjs-strapi-next-500-loop/state.yaml`
- task_id: `T008`
- objective: select exactly 10 compatible proposed rows from C136-C600, implement smallest safe proof, update ledger/state/receipts, and verify.
- allowed_files: unknown/empty
- verify:
  - `bun docs/goals/sonicjs-strapi-next-500-loop/check-significant-improvements.ts`
  - `focused tests for changed surface`
  - `bun run check:docs if docs changed`
  - `git diff --check`
- stop_if:
  - Need user approval for npm publish, deployed proof, public plugin routes, destructive import apply, or production migration.
  - Need to mark a row met without direct evidence.

Parallel-safety note:
- Worktree is already dirty across admin collection tests/components, API auth/public tests, docs, create-app, starter templates, schema files, and scripts.
- T008 implementation should wait for Judge-approved `allowed_files` to avoid overlapping another active Worker.

Candidate package suggestions for Judge:

1. Locale/public-delivery package: C186-C190
   - Files likely needed: `packages/schemas/src/public-delivery.ts`, `packages/schemas/src/__tests__/public-delivery.test.ts`, `apps/api/src/public/**`, `apps/api/src/tests/public/**`, `examples/public-fetch/**`, `docs/public/frontend-integration.md`, ledger/state/notes.
   - Why coherent: locale fallback, completeness, cache-key isolation, localized required fields, and frontend locale examples share public-delivery contract.
   - Risk: touches public API/cache paths; keep proof local, no deployed cache/i18n UI claim.

2. Media/access package: C191-C195
   - Files likely needed: `packages/schemas/src/media-access.ts`, `packages/schemas/src/__tests__/media-access.test.ts`, `apps/api/src/**`, `apps/api/src/tests/**`, `apps/admin/src/features/assets/**`, `docs/public/public-api.md`, `docs/public/operations-security.md`, ledger/state/notes.
   - Why coherent: media metadata, upload policy, cache headers, transform deferral, and signed access are one asset-governance slice.
   - Risk: private media/public asset boundary; no production upload, Cloudflare Images, or private-route claim without direct tests.

3. Security/ops contract package: C196-C200
   - Files likely needed: `apps/api/src/tests/auth/rbac.test.ts`, `apps/api/src/tests/auth/**`, `docs/public/public-api.md`, `docs/public/operations-security.md`, `packages/schemas/src/media-access.ts`, `packages/schemas/src/ops-readiness.ts`, `packages/schemas/src/__tests__/ops-readiness.test.ts`, ledger/state/notes.
   - Why coherent: tenant mutation proof, admin permission matrix, token boundary, rate limits, and audit redaction all strengthen public safety claims.
   - Risk: high-stakes auth/security; should require focused tests and claim scan before rows move to met.

4. Public API/cache/deployment-boundary package: C207-C216
   - Files likely needed: `apps/api/src/public/**`, `apps/api/src/tests/public/**`, `packages/schemas/src/public-delivery.ts`, `docs/public/quickstart.md`, `docs/public/public-api.md`, `docs/public/operations-security.md`, `docs/comparisons/sonicjs-improvement-roadmap.md`, `scripts/public-read-performance.ts`, `scripts/seed-smoke-db.test.ts`, `templates/starter/scripts/seed.ts`, ledger/state/notes.
   - Why coherent: cache tags, revalidation payloads, local perf fixture, remote-proof template, OpenAPI/GraphQL/migration boundaries, backup runbook, and seed idempotency form an operations-readiness slice.
   - Risk: includes production/deploy/migration language; Judge should narrow or split if allowed_files would be too broad.

Recommended next action:
- Judge/Skeptic should choose one 10-row package, populate T008 `allowed_files` with exact paths/globs, and keep high-risk stop conditions intact before any Worker implementation.
