# PRD Gap Closure Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Close the highest-impact implementation gaps between `PRD.md` and the current EdgeCMS codebase so scheduled visibility, cache correctness, assets, and AI/sync behavior match spec.

**Architecture:** We will close gaps in dependency order: lifecycle visibility first (source-of-truth correctness), then invalidation and sync correctness, then add missing asset domain/API/UI, and finally harden AI context/model routing. Each task is test-first with narrow changes and explicit verification commands.

**Tech Stack:** Cloudflare Workers, ElysiaJS, Drizzle ORM (D1), KV, R2, React + Vite, Dexie, ArkType, Bun test.

## Preflight

### Task 0: Isolated Execution Environment

**Files:**
- Modify: `none`
- Test: `none`

**Step 1: Create a dedicated worktree**

Run:
```bash
git worktree add ../edgecms-prd-gap codex/prd-gap-closure
```

**Step 2: Verify workspace health**

Run:
```bash
cd ../edgecms-prd-gap
bun install
bun run typecheck
```
Expected: install completes and typecheck is green before feature edits.

**Step 3: Capture baseline failing contracts**

Run:
```bash
bun test apps/api/src/public/public.controller.test.ts
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/cache/invalidation.service.test.ts
```
Expected: baseline captured for comparison after fixes.

**Step 4: Commit prep branch metadata**

Run:
```bash
git status --short
```
Expected: clean worktree before implementing Task 1.

**Step 5: Commit**

No commit in this preflight task.

---

### Task 1: Request-Time Lifecycle Filtering (P0)

**Files:**
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Modify: `apps/api/src/scheduling/ttl.service.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Test: `apps/api/src/cache/snapshot.service.test.ts`
- Test: `apps/api/src/scheduling/ttl.service.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`

**Step 1: Write failing tests**

Add tests for:
- `scheduled` entries included when `publishAt <= now` and not expired by `unpublishAt`.
- `published` entries excluded when `unpublishAt <= now`.
- TTL query considers future transitions regardless of status coupling assumptions.

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/scheduling/ttl.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: failures proving current behavior does not satisfy PRD scheduling semantics.

**Step 3: Write minimal implementation**

Implementation outline:
- Add a shared visibility predicate in snapshot generation based on `publishAt/unpublishAt` window.
- Remove strict `status === 'published'` dependency for public visibility.
- Ensure TTL nearest-transition scan covers relevant future `publishAt/unpublishAt` timestamps for collection entries.

**Step 4: Run test to verify it passes**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/scheduling/ttl.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: all tests pass with request-time evaluation behavior.

**Step 5: Commit**

```bash
git add apps/api/src/cache/snapshot.service.ts apps/api/src/scheduling/ttl.service.ts apps/api/src/public/public.controller.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/scheduling/ttl.service.test.ts apps/api/src/public/public.controller.test.ts
git commit -m "fix(api): enforce request-time publish window evaluation"
```

---

### Task 2: Cache Invalidation Consistency (P0)

**Files:**
- Modify: `apps/api/src/cache/invalidation.service.ts`
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Modify: `apps/api/src/commands/handlers/publishing-handlers.ts`
- Modify: `apps/api/src/commands/engine.ts`
- Test: `apps/api/src/cache/invalidation.service.test.ts`
- Test: `apps/api/src/commands/engine.test.ts`

**Step 1: Write failing test**

Add tests for:
- `publishNow`/`unpublishNow` invalidates both entry and collection snapshots.
- `updateEntry` invalidates collection snapshots when only `entryId` provided.
- `bulkUpdate` invalidates by `entryIds` (schema-accurate), not nonexistent `updates[]`.

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/api/src/cache/invalidation.service.test.ts
bun test apps/api/src/commands/engine.test.ts
```
Expected: current tag extraction gaps fail these cases.

**Step 3: Write minimal implementation**

Implementation outline:
- Normalize tag extraction against actual command payload shapes.
- Resolve `collectionId` lazily (entry lookup) when absent but required for list/singleton cache invalidation.
- Keep invalidation non-blocking, but deterministic for successful command paths.

**Step 4: Run test to verify it passes**

Run:
```bash
bun test apps/api/src/cache/invalidation.service.test.ts
bun test apps/api/src/commands/engine.test.ts
```
Expected: deterministic collection+entry invalidation behavior.

**Step 5: Commit**

```bash
git add apps/api/src/cache/invalidation.service.ts apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/commands/handlers/publishing-handlers.ts apps/api/src/commands/engine.ts apps/api/src/cache/invalidation.service.test.ts apps/api/src/commands/engine.test.ts
git commit -m "fix(cache): make command invalidation coverage consistent"
```

---

### Task 3: Asset Domain and API (P0)

**Files:**
- Create: `apps/api/src/database/schema/assets.schema.ts`
- Modify: `apps/api/src/database/schema/index.ts`
- Create: `apps/api/src/assets/assets.repository.ts`
- Create: `apps/api/src/assets/assets.service.ts`
- Create: `apps/api/src/assets/assets.controller.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/drizzle/migrations/*` (new generated migration)
- Test: `apps/api/src/assets/assets.service.test.ts`
- Test: `apps/api/src/assets/assets.controller.test.ts`

**Step 1: Write failing test**

Add tests for:
- `POST /api/admin/assets/upload` stores metadata + variant rows.
- `GET /api/admin/assets` and `GET /api/admin/assets/:id` return expected metadata shape.
- `GET /api/public/assets/:id/:variant.:format` resolves variant key and returns cache headers.

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
```
Expected: failures because asset module/routes/tables do not exist.

**Step 3: Write minimal implementation**

Implementation outline:
- Add `assets` and `asset_variants` tables.
- Implement upload path (initially metadata + R2 object persistence) with clear extension points for jsquash transforms.
- Implement admin list/detail/delete and public variant delivery route.
- Register controller in both global and tenant route groups.

**Step 4: Run test to verify it passes**

Run:
```bash
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun run --filter api typecheck
```
Expected: new asset API contracts are green and typed.

**Step 5: Commit**

```bash
git add apps/api/src/database/schema/assets.schema.ts apps/api/src/database/schema/index.ts apps/api/src/assets apps/api/drizzle/migrations apps/api/src/main.ts apps/api/src/app.ts
git commit -m "feat(api): add asset tables and admin/public asset endpoints"
```

---

### Task 4: Admin Media Field + Upload UX (P1)

**Files:**
- Modify: `apps/admin/src/features/entries/components/field-renderer.tsx`
- Create: `apps/admin/src/features/assets/api.ts`
- Create: `apps/admin/src/features/assets/asset-picker.tsx`
- Modify: `apps/admin/src/features/entries/components/entry-form.tsx`
- Test: `apps/admin/src/features/entries/entry-edit.test.tsx`
- Test: `apps/admin/src/features/entries/entry-create.test.tsx`

**Step 1: Write failing test**

Add tests verifying:
- `media` field opens an asset picker and selects stored asset IDs (not free-form URL input).
- Selected media persists through command payloads and form submission.

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
```
Expected: tests fail because media field is currently plain text.

**Step 3: Write minimal implementation**

Implementation outline:
- Replace media URL input with picker/search against new assets API.
- Store canonical asset reference (`assetId` + optional variant preference) in entry data.
- Keep fallback rendering for legacy string values.

**Step 4: Run test to verify it passes**

Run:
```bash
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
bun run --filter admin typecheck
```
Expected: media workflow works in create/edit forms.

**Step 5: Commit**

```bash
git add apps/admin/src/features/entries/components/field-renderer.tsx apps/admin/src/features/assets/api.ts apps/admin/src/features/assets/asset-picker.tsx apps/admin/src/features/entries/components/entry-form.tsx apps/admin/src/features/entries/entry-create.test.tsx apps/admin/src/features/entries/entry-edit.test.tsx
git commit -m "feat(admin): add media asset picker for entry fields"
```

---

### Task 5: AI Context Pack and Router Integration (P1)

**Files:**
- Modify: `apps/api/src/ai/ai.service.ts`
- Modify: `apps/api/src/ai/context/context-builder.ts`
- Modify: `apps/api/src/ai/router/model-router.ts`
- Test: `apps/api/src/ai/ai.service.test.ts`
- Test: `apps/api/src/ai/context/context-builder.test.ts`
- Test: `apps/api/src/ai/router/model-router.test.ts`

**Step 1: Write failing test**

Add tests for:
- context pack includes real collections and optional entry context from DB.
- model tier selection follows inferred command complexity, not fixed mid-tier.

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/api/src/ai/ai.service.test.ts
bun test apps/api/src/ai/context/context-builder.test.ts
bun test apps/api/src/ai/router/model-router.test.ts
```
Expected: fails due empty-collection context TODO and fixed mid-tier call.

**Step 3: Write minimal implementation**

Implementation outline:
- Load collections (and optional entry data) before prompt generation.
- Add tier-selection strategy using command intent/tool-call complexity.
- Keep provider fallback through existing registry and gateway path.

**Step 4: Run test to verify it passes**

Run:
```bash
bun test apps/api/src/ai/ai.service.test.ts
bun test apps/api/src/ai/context/context-builder.test.ts
bun test apps/api/src/ai/router/model-router.test.ts
```
Expected: AI path now uses real context and routing policy.

**Step 5: Commit**

```bash
git add apps/api/src/ai/ai.service.ts apps/api/src/ai/context/context-builder.ts apps/api/src/ai/router/model-router.ts apps/api/src/ai/ai.service.test.ts apps/api/src/ai/context/context-builder.test.ts apps/api/src/ai/router/model-router.test.ts
git commit -m "feat(ai): use DB-backed context pack and tiered model routing"
```

---

### Task 6: Sync Conflict Server-State Contract (P1)

**Files:**
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/admin/src/features/sync/sync-engine.ts`
- Test: `apps/api/src/sync/sync.controller.test.ts`
- Test: `apps/admin/src/features/sync/sync-engine.test.ts`

**Step 1: Write failing test**

Add tests requiring conflict results to include canonical server state (`entry`, `version`, and conflicting fields) for merge UI.

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/admin/src/features/sync/sync-engine.test.ts
```
Expected: current conflict path lacks useful `serverState`.

**Step 3: Write minimal implementation**

Implementation outline:
- On `VERSION_CONFLICT`, fetch and return latest entry state from handler/controller.
- Ensure client stores this shape and conflict resolver reads from consistent keys.

**Step 4: Run test to verify it passes**

Run:
```bash
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/admin/src/features/sync/sync-engine.test.ts
```
Expected: conflict resolver receives complete server context.

**Step 5: Commit**

```bash
git add apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/sync/sync.controller.ts apps/admin/src/features/sync/sync-engine.ts apps/api/src/sync/sync.controller.test.ts apps/admin/src/features/sync/sync-engine.test.ts
git commit -m "fix(sync): return canonical server state for version conflicts"
```

---

## Final Verification

Run:
```bash
bun run typecheck
bun run test:api
bun run test:admin
```

Manual verification:
- Upload and retrieve asset variants through admin + public endpoints.
- Confirm scheduled entry appears/disappears by timestamp windows without status mutation dependence.
- Confirm cache invalidates list and entry snapshots after publish/unpublish/update.

## Open Decisions (must resolve before implementation)

1. `transaction` command semantics: implement best-effort (current) or redesign command to pre-validate all operations and reject unless guaranteed safe.
2. Image pipeline scope in this phase: metadata+R2 first, or full jsquash resize/encode (WebP/AVIF) in same milestone.
3. Security PRD parity (Entra/JWT/CSRF/rate limiting) should be a dedicated follow-up plan because it is cross-cutting and high-risk.
