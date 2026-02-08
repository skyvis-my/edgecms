# PRD v2.1 Codebase Alignment Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Bring the current EdgeCMS codebase into full behavioral alignment with `PRD.md` v2.1 while enforcing comprehensive automated test coverage and green static checks.

**Architecture:** Execute in quality-first order: restore green `typecheck`/lint baseline, then close highest-risk product gaps (security, assets pipeline, AI execution flow, plugin/runtime hooks, observability), and finish with CI-grade test hardening and release gates. Every task is test-first and lands in small commits.

**Tech Stack:** Cloudflare Workers, ElysiaJS, Drizzle ORM (D1), KV, R2, Durable Objects, React + Vite, TanStack Query, Dexie, ArkType, Bun test.

## Baseline (Measured on 2026-02-07)

- `bun run test:api` passes (692 tests).
- `bun run test:admin` passes (245 tests).
- `bun run --filter edgecms-api typecheck` fails (mock typing issues in tests).
- `bun run --filter edgecms-admin typecheck` fails (`edgecms-api/contract` typed as `unknown`).
- `bun run lint` fails (Oxlint errors + warnings).

This plan assumes no rollback of existing local work; all changes are additive/fix-forward.

## PRD Gap Matrix (Current)

| PRD Area | Current State | Gap to Close |
|---|---|---|
| §8 Scheduling + request-time visibility | Mostly implemented | Add boundary-condition integration tests + singleton route parity |
| §10 Command engine + diff | Implemented | Add plugin hook lifecycle around command execution |
| §11 Offline-first sync | Implemented | Fix conflict-resolver contract usage in UI (`serverState.entry`) |
| §12 AI tool-driven editing | Partial | Command palette still has TODO and does not execute generated commands |
| §13 API contracts | Partial | Singleton/public route parity mismatch; admin client contract typing broken |
| §14 Image pipeline | Partial | Upload contract is base64 JSON, metadata schema incomplete, variant strategy not PRD-complete |
| §15 Security | Partial | RBAC based on caller headers instead of session/tenant membership claims |
| §16 Plugin system | Partial | Registry exists but not wired into command/AI runtime paths |
| §22 Observability | Partial | Minimal in-memory counter only; no structured tracing/flow metrics tests |
| Quality gates | Failing | Typecheck/lint failures block deterministic delivery confidence |

## Comprehensive Test Matrix (Must Add/Strengthen)

### A. Static and contract
- API and Admin `typecheck` must pass with strict settings.
- Lint gate must pass (`oxlint check .`).
- Contract typing test: admin `eden` client must compile against exported API contract type.

### B. Security and authorization
- Mutation requests must ignore spoofed `x-edge-role` headers.
- Session role/membership must gate admin and tenant mutation routes.
- CSRF checks on all unsafe admin methods.
- Rate-limit behavior by actor + tenant + path with deterministic reset windows.

### C. Scheduling and public visibility
- `scheduled` entries visible only inside `[publishAt, unpublishAt)` window.
- `draft/archived` never visible publicly.
- TTL shrinks to nearest transition and respects bounds [60, 3600].
- Durable Object alarm execution invalidates affected snapshot version keys.

### D. Assets/media
- Multipart upload contract with max size validation.
- Variant generation for `thumbnail/small/medium/large` WebP and optional AVIF.
- Metadata persistence includes `width`, `height`, `file_size`, and variant rows.
- Public asset delivery supports explicit format and Accept negotiation fallback.

### E. AI workflows
- Context pack contains live collection schema and optional entry context.
- Model tier routing follows command complexity mapping.
- Command palette executes generated commands (not TODO path).
- Dry-run preview and execute flow both validated in UI tests.

### F. Plugins and observability
- `beforeCommand`/`afterCommand`/`beforeAiCommand` hooks run in deterministic order.
- Hook failures have explicit fail-open/fail-closed behavior covered by tests.
- Request IDs propagated through API responses and logs.
- Metrics emitted for cache hit/miss, scheduler alarm, sync push/pull, and AI command runs.

### G. End-to-end smoke
- Offline edit -> queued sync -> conflict -> merge -> successful resync.
- Schedule publish/unpublish boundary crossing with cache refresh.
- Upload image -> retrieve negotiated variant -> immutable cache headers.

---

### Task 0: Restore Green Quality Gates (P0)

**Files:**
- Modify: `apps/api/test-utils/typed-mock.ts`
- Modify: `apps/api/src/cache/invalidation.service.test.ts`
- Modify: `apps/api/src/cache/snapshot.service.test.ts`
- Modify: `apps/api/src/entries/entries.service.test.ts`
- Create: `apps/api/src/contract.ts`
- Modify: `apps/api/package.json`
- Modify: `apps/admin/src/types/edgecms-api-contract.d.ts`
- Modify: `apps/admin/src/lib/eden-client.ts`

**Step 1: Write failing compile checks**

Run:
```bash
bun run --filter edgecms-api typecheck
bun run --filter edgecms-admin typecheck
bun run lint
```
Expected: FAIL (current baseline).

**Step 2: Add/adjust typed test wrappers and API contract export**

Implementation sketch:
```ts
// apps/api/src/contract.ts
import { createApp } from './app'
export type App = ReturnType<typeof createApp>
```

```json
// apps/api/package.json
{
  "exports": {
    ".": "./src/main.ts",
    "./contract": "./src/contract.ts"
  }
}
```

**Step 3: Fix mocked repository typing in tests**

Replace direct mocked property calls with typed wrappers per repository method so `.mockResolvedValue*` is type-safe.

**Step 4: Re-run checks**

Run:
```bash
bun run --filter edgecms-api typecheck
bun run --filter edgecms-admin typecheck
bun run lint
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/test-utils/typed-mock.ts apps/api/src/cache/invalidation.service.test.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/entries/entries.service.test.ts apps/api/src/contract.ts apps/api/package.json apps/admin/src/types/edgecms-api-contract.d.ts apps/admin/src/lib/eden-client.ts
git commit -m "chore: restore green typecheck and typed api contract export"
```

---

### Task 1: Session-Backed RBAC and Security Enforcement (P0)

**Files:**
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/auth/rbac.ts`
- Modify: `apps/api/src/auth/auth.middleware.ts`
- Modify: `apps/api/src/tenants/tenant-context.ts`
- Modify: `apps/api/src/tenants/tenant.middleware.ts`
- Test: `apps/api/src/auth/auth.middleware.test.ts`
- Test: `apps/api/src/auth/rate-limit.middleware.test.ts`
- Test: `apps/api/src/tenants/tenant.middleware.test.ts`
- Test: `apps/api/src/tenants/tenant-integration.test.ts`

**Step 1: Write failing security tests**

Add tests for:
- header spoofing (`x-edge-role: admin`) without valid role claim is denied,
- tenant admin endpoints require super-admin/member role,
- CSRF required for unsafe methods on admin routes.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/auth/auth.middleware.test.ts
bun test apps/api/src/auth/rate-limit.middleware.test.ts
bun test apps/api/src/tenants/tenant.middleware.test.ts
bun test apps/api/src/tenants/tenant-integration.test.ts
```
Expected: FAIL on spoofing/claim checks.

**Step 3: Implement minimal secure role resolution**

Implementation sketch:
```ts
// derive role from authenticated session + tenant membership, not request headers
const actorRole = await resolveActorRoleFromSession(ctx.user, tenantCtx)
if (isAdminMutationPath(path, method) && !canMutate(actorRole)) return forbidden()
```

**Step 4: Re-run tests**

Run the same commands.
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/app.ts apps/api/src/main.ts apps/api/src/auth/rbac.ts apps/api/src/auth/auth.middleware.ts apps/api/src/tenants/tenant-context.ts apps/api/src/tenants/tenant.middleware.ts apps/api/src/auth/auth.middleware.test.ts apps/api/src/auth/rate-limit.middleware.test.ts apps/api/src/tenants/tenant.middleware.test.ts apps/api/src/tenants/tenant-integration.test.ts
git commit -m "fix(auth): enforce session-backed rbac and anti-spoofing guards"
```

---

### Task 2: Plugin Hook Runtime Integration (P1)

**Files:**
- Modify: `apps/api/src/plugins/plugin-hooks.ts`
- Modify: `apps/api/src/plugins/plugin-registry.ts`
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Test: `apps/api/src/plugins/plugin-registry.test.ts`
- Test: `apps/api/src/commands/engine.test.ts`
- Test: `apps/api/src/ai/ai.controller.test.ts`

**Step 1: Write failing lifecycle tests**

Add assertions that:
- `beforeCommand` runs before handler execution,
- `afterCommand` runs after success/failure with result context,
- `beforeAiCommand` runs for AI command endpoint.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/plugins/plugin-registry.test.ts
bun test apps/api/src/commands/engine.test.ts
bun test apps/api/src/ai/ai.controller.test.ts
```
Expected: FAIL (hooks currently not wired).

**Step 3: Implement hook invocation points**

Implementation sketch:
```ts
await pluginRegistry.execute('beforeCommand', ctx)
const result = await handler(...)
await pluginRegistry.execute('afterCommand', { ...ctx, result })
```

**Step 4: Re-run tests**

Run same commands.
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/plugins/plugin-hooks.ts apps/api/src/plugins/plugin-registry.ts apps/api/src/commands/engine.ts apps/api/src/ai/ai.controller.ts apps/api/src/plugins/plugin-registry.test.ts apps/api/src/commands/engine.test.ts apps/api/src/ai/ai.controller.test.ts
git commit -m "feat(plugins): wire hook lifecycle into command and ai runtime"
```

---

### Task 3: Asset Pipeline and Schema Parity with PRD §14 (P0)

**Files:**
- Modify: `apps/api/src/database/schema/assets.schema.ts`
- Modify: `apps/api/src/database/schema/index.ts`
- Modify: `apps/api/drizzle/migrations/*` (new migration)
- Modify: `apps/api/src/assets/assets.repository.ts`
- Modify: `apps/api/src/assets/assets.service.ts`
- Modify: `apps/api/src/assets/assets.controller.ts`
- Modify: `apps/api/src/assets/image-pipeline.ts`
- Modify: `apps/api/src/assets/r2-keys.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Test: `apps/api/src/assets/assets.repository.test.ts`
- Test: `apps/api/src/assets/assets.service.test.ts`
- Test: `apps/api/src/assets/assets.controller.test.ts`
- Test: `apps/api/src/assets/image-pipeline.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`

**Step 1: Write failing media contract tests**

Add tests for:
- multipart upload (`POST /api/admin/assets/upload`),
- variant set: `thumbnail/small/medium/large` (+ original),
- format negotiation `AVIF > WebP > original`,
- metadata fields (`file_size`, dimensions, blurhash placeholder if present).

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/assets/assets.repository.test.ts
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/assets/image-pipeline.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: FAIL on contract/metadata/variant expectations.

**Step 3: Implement minimal PRD-compliant pipeline**

Implementation sketch:
```ts
const variants = ['thumbnail', 'small', 'medium', 'large'] as const
// encode webp required, avif optional; persist variant rows with format/size/dimensions
```

**Step 4: Re-run tests and typecheck**

Run:
```bash
bun test apps/api/src/assets/assets.repository.test.ts
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/assets/image-pipeline.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun run --filter edgecms-api typecheck
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/database/schema/assets.schema.ts apps/api/src/database/schema/index.ts apps/api/drizzle/migrations apps/api/src/assets/assets.repository.ts apps/api/src/assets/assets.service.ts apps/api/src/assets/assets.controller.ts apps/api/src/assets/image-pipeline.ts apps/api/src/assets/r2-keys.ts apps/api/src/public/public.controller.ts apps/api/src/assets/assets.repository.test.ts apps/api/src/assets/assets.service.test.ts apps/api/src/assets/assets.controller.test.ts apps/api/src/assets/image-pipeline.test.ts apps/api/src/public/public.controller.test.ts
git commit -m "feat(media): align asset schema and image pipeline to prd contract"
```

---

### Task 4: Public API Scheduling and Route Parity (P0)

**Files:**
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Modify: `apps/api/src/scheduling/ttl.service.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Modify: `apps/api/src/scheduling/publish-scheduler.do.ts`
- Test: `apps/api/src/cache/snapshot.service.test.ts`
- Test: `apps/api/src/scheduling/ttl.service.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`
- Test: `apps/api/src/scheduling/publish-scheduler.test.ts`

**Step 1: Write failing boundary tests**

Add cases for:
- exact boundary (`publishAt === now`, `unpublishAt === now`),
- singleton route parity (`/api/public/:singleton` compatibility),
- DO alarm triggering invalidation behavior after schedule transitions.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/scheduling/ttl.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
bun test apps/api/src/scheduling/publish-scheduler.test.ts
```
Expected: FAIL on at least one boundary/parity case.

**Step 3: Implement deterministic boundary behavior**

Implementation sketch:
```ts
const visible = (publishAt == null || publishAt <= now) && (unpublishAt == null || unpublishAt > now)
```

**Step 4: Re-run tests**

Run same commands.
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/cache/snapshot.service.ts apps/api/src/scheduling/ttl.service.ts apps/api/src/public/public.controller.ts apps/api/src/scheduling/publish-scheduler.do.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/scheduling/ttl.service.test.ts apps/api/src/public/public.controller.test.ts apps/api/src/scheduling/publish-scheduler.test.ts
git commit -m "fix(public): enforce boundary-safe schedule visibility and route parity"
```

---

### Task 5: AI Execution Flow and Command Palette Completion (P1)

**Files:**
- Modify: `apps/admin/src/features/ai/components/command-palette.tsx`
- Modify: `apps/admin/src/features/commands/use-execute-command.ts`
- Modify: `apps/admin/src/features/ai/api.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Modify: `apps/api/src/ai/ai.service.ts`
- Test: `apps/admin/src/features/ai/command-palette.test.tsx`
- Test: `apps/admin/src/features/commands/use-execute-command.test.tsx`
- Test: `apps/api/src/ai/ai.controller.test.ts`
- Test: `apps/api/src/ai/ai.service.test.ts`

**Step 1: Write failing AI UX tests**

Add tests for:
- selecting AI suggestion executes commands (not TODO no-op),
- execution uses generated command payloads without re-generating from prompt,
- failed command shows actionable error and preserves dialog state.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/admin/src/features/ai/command-palette.test.tsx
bun test apps/admin/src/features/commands/use-execute-command.test.tsx
bun test apps/api/src/ai/ai.controller.test.ts
bun test apps/api/src/ai/ai.service.test.ts
```
Expected: FAIL on execution-path assertions.

**Step 3: Implement command execution wiring**

Implementation sketch:
```ts
for (const cmd of aiResult.commands) {
  await executeCommandMutation.mutateAsync(cmd)
}
```

**Step 4: Re-run tests and admin typecheck**

Run:
```bash
bun test apps/admin/src/features/ai/command-palette.test.tsx
bun test apps/admin/src/features/commands/use-execute-command.test.tsx
bun test apps/api/src/ai/ai.controller.test.ts
bun test apps/api/src/ai/ai.service.test.ts
bun run --filter edgecms-admin typecheck
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/admin/src/features/ai/components/command-palette.tsx apps/admin/src/features/commands/use-execute-command.ts apps/admin/src/features/ai/api.ts apps/api/src/ai/ai.controller.ts apps/api/src/ai/ai.service.ts apps/admin/src/features/ai/command-palette.test.tsx apps/admin/src/features/commands/use-execute-command.test.tsx apps/api/src/ai/ai.controller.test.ts apps/api/src/ai/ai.service.test.ts
git commit -m "feat(ai): complete palette execution flow and deterministic command run path"
```

---

### Task 6: Sync Conflict Resolver Contract Consistency (P1)

**Files:**
- Modify: `apps/admin/src/features/sync/components/conflict-resolver.tsx`
- Modify: `apps/admin/src/features/sync/sync-engine.ts`
- Modify: `apps/admin/src/features/sync/local-db.ts`
- Test: `apps/admin/src/features/sync/sync-engine.test.ts`
- Create: `apps/admin/src/features/sync/conflict-resolver.test.tsx`

**Step 1: Write failing conflict UI tests**

Add tests verifying resolver reads `serverState.entry.data` and merges correctly by field selection.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/admin/src/features/sync/sync-engine.test.ts
bun test apps/admin/src/features/sync/conflict-resolver.test.tsx
```
Expected: FAIL due current `serverState.data` assumption in UI.

**Step 3: Implement contract-aligned resolver mapping**

Implementation sketch:
```ts
const serverEntry = conflict.serverState?.entry
const serverData = isRecord(serverEntry?.data) ? serverEntry.data : {}
```

**Step 4: Re-run tests**

Run same commands.
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/admin/src/features/sync/components/conflict-resolver.tsx apps/admin/src/features/sync/sync-engine.ts apps/admin/src/features/sync/local-db.ts apps/admin/src/features/sync/sync-engine.test.ts apps/admin/src/features/sync/conflict-resolver.test.tsx
git commit -m "fix(sync): align conflict resolver with serverState entry contract"
```

---

### Task 7: Observability and Traceability Coverage (P1)

**Files:**
- Create: `apps/api/src/observability/tracing.ts`
- Modify: `apps/api/src/observability/metrics.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Test: `apps/api/src/main.test.ts`
- Create: `apps/api/src/observability/metrics.test.ts`
- Modify: `apps/api/src/commands/engine.test.ts`
- Modify: `apps/api/src/sync/sync.controller.test.ts`
- Modify: `apps/api/src/ai/ai.controller.test.ts`

**Step 1: Write failing telemetry tests**

Add tests for:
- request ID propagation,
- per-path http metrics,
- AI/sync/command counters and tagged dimensions,
- non-blocking behavior when telemetry sink throws.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/main.test.ts
bun test apps/api/src/observability/metrics.test.ts
bun test apps/api/src/commands/engine.test.ts
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/api/src/ai/ai.controller.test.ts
```
Expected: FAIL on missing telemetry assertions.

**Step 3: Implement lightweight tracing + structured metrics**

Implementation sketch:
```ts
incrementMetric('sync_push_total', { status: 'success', tenant: tenantSlug ?? 'global' })
```

**Step 4: Re-run tests**

Run same commands.
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/observability/tracing.ts apps/api/src/observability/metrics.ts apps/api/src/main.ts apps/api/src/app.ts apps/api/src/commands/engine.ts apps/api/src/sync/sync.controller.ts apps/api/src/ai/ai.controller.ts apps/api/src/main.test.ts apps/api/src/observability/metrics.test.ts apps/api/src/commands/engine.test.ts apps/api/src/sync/sync.controller.test.ts apps/api/src/ai/ai.controller.test.ts
git commit -m "feat(observability): add request tracing and runtime metrics coverage"
```

---

### Task 8: Final Comprehensive Test Pass + CI Gate Hardening (P0)

**Files:**
- Modify: `package.json`
- Modify: `apps/api/package.json`
- Modify: `apps/admin/package.json`
- Create: `scripts/check-merge-markers.sh` (if not already present)
- Modify: CI workflow files under `.github/workflows/*` (if repository uses them)

**Step 1: Add failing gate script checks**

Add/ensure scripts:
- `check:types` -> both app typechecks,
- `check:tests` -> both app test suites,
- `check:lint` -> oxlint,
- optional coverage scripts (`--coverage`) for both apps.

**Step 2: Run full gate locally**

Run:
```bash
bun run typecheck
bun run test:api
bun run test:admin
bun run lint
```
Expected: PASS.

**Step 3: Add test inventory docs update**

Update README/docs with the canonical quality gate command and required pass criteria.

**Step 4: Re-run full gate after docs/scripts updates**

Run the same commands.
Expected: PASS.

**Step 5: Commit**

```bash
git add package.json apps/api/package.json apps/admin/package.json scripts/check-merge-markers.sh README.md docs/plans/2026-02-07-prd-codebase-implementation-plan.md
git commit -m "chore(ci): enforce full typecheck lint and comprehensive test gates"
```

---

## Final Verification Checklist

Run:
```bash
bun run typecheck
bun run test:api
bun run test:admin
bun run lint
```

Manual smoke checks:
- Upload an image and verify variant negotiation (`AVIF > WebP > original`) from `/api/public/assets/...`.
- Schedule publish/unpublish near boundary timestamps and verify public visibility flips correctly.
- Trigger sync conflict and confirm resolver merges from canonical `serverState.entry`.
- Trigger AI command from command palette and verify actual command execution (not no-op).
- Verify admin mutation route rejects spoofed role headers without valid session claims.

## Open Decisions

1. Entra ID rollout timing: replace `better-auth` email/password now, or stage provider migration behind adapter.
2. jsquash rollout depth: immediate full WASM encode pipeline vs phased adapter with fallback.
3. Plugin failure policy: fail-open (availability) vs fail-closed (consistency/security) by hook type.
4. Tenant infrastructure isolation: immediate runtime binding resolution vs documented staged rollout.
