# PRD Gap Audit Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Close the highest-risk implementation gaps between `PRD.md` and the current codebase so EdgeCMS behavior matches product requirements for publish windows, cache correctness, assets/image delivery, AI behavior, and security.

**Architecture:** Execute in dependency order: first fix correctness paths that affect public content (`snapshot` visibility and invalidation), then close offline/AI correctness, then implement missing media domain and image pipeline, and finally harden security, plugin hooks, and observability. Keep each change test-first and ship in small commits.

**Tech Stack:** Cloudflare Workers, ElysiaJS, Drizzle ORM (D1), KV, R2, Durable Objects, React + Vite, TanStack Query, Dexie, ArkType, Bun test.

## PRD Coverage Gap Matrix

| PRD Area | Current State | Evidence | Gap |
|---|---|---|---|
| §8.2 Request-time publish window | Partial | `apps/api/src/cache/snapshot.service.ts` filters `status: 'published'` and rejects non-published entries | `scheduled` entries with `publishAt <= now` are not query-visible unless background transition already ran |
| §8.4 Proactive invalidation | Partial | DO exists: `apps/api/src/scheduling/publish-scheduler.do.ts`; invalidation relies on command-side tag extraction | Collection-level invalidation is incomplete for publish/unpublish and bulk updates |
| §10 Command cache invalidation | Partial | `apps/api/src/cache/invalidation.service.ts` expects `bulkUpdate.updates[]` shape that does not match schema (`entryIds + updates`) | Snapshot invalidation misses affected collection/list snapshots |
| §11.4 Conflict resolution | Partial | Sync returns `serverState` from command result, but `VERSION_CONFLICT` path in `apps/api/src/commands/handlers/entry-handlers.ts` does not include canonical server entry | Conflict UI cannot reliably field-merge against latest server document |
| §12 AI context + model routing | Partial | `apps/api/src/ai/ai.service.ts` still has TODO and builds context with `collections: []`; fixed `mid` model selection | AI tool generation is not context-aware and not using command-tier router |
| §13/§14 Assets + image pipeline | Missing | No `assets` schema/controllers/routes in `apps/api/src`; no media upload pipeline | PRD asset endpoints, metadata, variants, and format negotiation are absent |
| §15 Security | Partial | `apps/api/src/auth/auth.ts` uses email/password better-auth; no CSRF/rate-limit middleware | Entra/JWT/RBAC/CSRF/rate-limiting parity not implemented |
| §16 Plugin system | Missing | No plugin registry/loader/hook modules under `apps/api/src` | Route/schema/UI/AI extension points unavailable |
| §22 Observability | Partial | scattered `console.error` only | No request tracing, cache metrics, scheduler alarm metrics, or AI telemetry surface |

---

### Task 0: Baseline Validation and Scope Lock

**Files:**
- Modify: `none`
- Test: `apps/api/src/public/public.controller.test.ts`
- Test: `apps/api/src/cache/invalidation.service.test.ts`
- Test: `apps/api/src/sync/sync.controller.test.ts`
- Test: `apps/api/src/ai/ai.service.test.ts`

**Step 1: Run baseline targeted tests**

Run:
```bash
bun test apps/api/src/public/public.controller.test.ts
bun test apps/api/src/cache/invalidation.service.test.ts
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/api/src/ai/ai.service.test.ts
```
Expected: capture existing behavior before changes.

**Step 2: Run full API typecheck**

Run:
```bash
bun run --filter api typecheck
```
Expected: green baseline before feature edits.

**Step 3: Commit**

No commit in baseline task.

---

### Task 1: Request-Time Lifecycle Visibility (P0)

**Files:**
- Modify: `apps/api/src/entries/entries.repository.ts`
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Test: `apps/api/src/cache/snapshot.service.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`

**Step 1: Write failing tests for publish-window filtering**

Add tests for:
- `scheduled` entry included when `publishAt <= now` and (`unpublishAt` is null or in future).
- `published` entry excluded when `unpublishAt <= now`.
- singleton endpoint follows same publish-window logic.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: failures against current `status === 'published'` behavior.

**Step 3: Implement publish-window query semantics**

Implementation:
- Add repository helper(s) for “publicly visible now” entries by collection.
- Update snapshot generation and singleton fetch to use publish-window predicate.
- Keep status for editorial workflow, but not as sole public visibility gate.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/cache/snapshot.service.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: pass with request-time semantics from PRD §8.2.

**Step 5: Commit**

```bash
git add apps/api/src/entries/entries.repository.ts apps/api/src/cache/snapshot.service.ts apps/api/src/public/public.controller.ts apps/api/src/cache/snapshot.service.test.ts apps/api/src/public/public.controller.test.ts
git commit -m "fix(public): evaluate publish/unpublish windows at request time"
```

---

### Task 2: Cache Invalidation Accuracy for Publish/Bulk (P0)

**Files:**
- Modify: `apps/api/src/cache/invalidation.service.ts`
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/commands/handlers/publishing-handlers.ts`
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Test: `apps/api/src/cache/invalidation.service.test.ts`
- Test: `apps/api/src/commands/engine.test.ts`

**Step 1: Write failing invalidation tests**

Add tests for:
- `publishNow` and `unpublishNow` invalidating both entry and collection snapshots.
- `bulkUpdate` invalidating all touched entries and affected collection list snapshots.
- `updateEntry` with only `entryId` still invalidating collection list snapshots.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/cache/invalidation.service.test.ts
bun test apps/api/src/commands/engine.test.ts
```
Expected: failures from payload-shape mismatch and missing collection tags.

**Step 3: Implement deterministic tag extraction**

Implementation:
- Replace bulk-update tag extraction logic with schema-correct `entryIds` handling.
- Allow engine to derive tags from command payload plus handler result data (for collectionId recovery).
- Ensure publish/unpublish path derives collection tag even when payload has only `entryId`.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/cache/invalidation.service.test.ts
bun test apps/api/src/commands/engine.test.ts
```
Expected: list + entry invalidation behavior is stable.

**Step 5: Commit**

```bash
git add apps/api/src/cache/invalidation.service.ts apps/api/src/commands/engine.ts apps/api/src/commands/handlers/publishing-handlers.ts apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/cache/invalidation.service.test.ts apps/api/src/commands/engine.test.ts
git commit -m "fix(cache): align invalidation tags with command payloads and results"
```

---

### Task 3: Sync Conflict Canonical Server State (P1)

**Files:**
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/admin/src/features/sync/sync-engine.ts`
- Modify: `apps/admin/src/features/sync/components/conflict-resolver.tsx`
- Test: `apps/api/src/sync/sync.controller.test.ts`
- Test: `apps/admin/src/features/sync/sync-engine.test.ts`

**Step 1: Write failing tests for conflict payload contract**

Add tests asserting `VERSION_CONFLICT` returns:
- latest `entry` payload,
- latest `version`,
- conflict metadata consumable by UI.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/admin/src/features/sync/sync-engine.test.ts
```
Expected: current response lacks canonical server document.

**Step 3: Implement server-state contract**

Implementation:
- In optimistic-version failure path, include latest entry snapshot in error data.
- Keep sync API result shape stable but ensure `serverState` is populated with typed fields.
- Update conflict resolver UI to consume this shape without ad-hoc parsing.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/sync/sync.controller.test.ts
bun test apps/admin/src/features/sync/sync-engine.test.ts
```
Expected: conflict flow has deterministic merge context.

**Step 5: Commit**

```bash
git add apps/api/src/commands/handlers/entry-handlers.ts apps/api/src/sync/sync.controller.ts apps/admin/src/features/sync/sync-engine.ts apps/admin/src/features/sync/components/conflict-resolver.tsx apps/api/src/sync/sync.controller.test.ts apps/admin/src/features/sync/sync-engine.test.ts
git commit -m "fix(sync): return canonical server state for version conflicts"
```

---

### Task 4: AI Context Pack + Tiered Model Routing (P1)

**Files:**
- Modify: `apps/api/src/ai/ai.service.ts`
- Modify: `apps/api/src/ai/context/context-builder.ts`
- Modify: `apps/api/src/ai/router/model-router.ts`
- Modify: `apps/api/src/ai/ai.controller.ts`
- Test: `apps/api/src/ai/ai.service.test.ts`
- Test: `apps/api/src/ai/context/context-builder.test.ts`
- Test: `apps/api/src/ai/router/model-router.test.ts`

**Step 1: Write failing tests for DB-backed context and router usage**

Add tests verifying:
- context includes real collections (and optional current entry),
- command generation does not hardcode `mid` tier,
- router maps command/tool complexity as expected by PRD §12.4.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/ai/ai.service.test.ts
bun test apps/api/src/ai/context/context-builder.test.ts
bun test apps/api/src/ai/router/model-router.test.ts
```
Expected: current TODO/placeholder logic fails expectations.

**Step 3: Implement context hydration + routing**

Implementation:
- Load collection schemas and optional entry context from D1 before prompt build.
- Route generation by intended command complexity using model-router (nano/mid/heavy).
- Keep provider fallback behavior unchanged.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/ai/ai.service.test.ts
bun test apps/api/src/ai/context/context-builder.test.ts
bun test apps/api/src/ai/router/model-router.test.ts
```
Expected: AI path is context-aware and tier-routed.

**Step 5: Commit**

```bash
git add apps/api/src/ai/ai.service.ts apps/api/src/ai/context/context-builder.ts apps/api/src/ai/router/model-router.ts apps/api/src/ai/ai.controller.ts apps/api/src/ai/ai.service.test.ts apps/api/src/ai/context/context-builder.test.ts apps/api/src/ai/router/model-router.test.ts
git commit -m "feat(ai): hydrate context pack from DB and apply tiered model routing"
```

---

### Task 5: Asset Domain, Metadata, and API Surface (P0)

**Files:**
- Create: `apps/api/src/database/schema/assets.schema.ts`
- Modify: `apps/api/src/database/schema/index.ts`
- Create: `apps/api/src/assets/assets.repository.ts`
- Create: `apps/api/src/assets/assets.service.ts`
- Create: `apps/api/src/assets/assets.controller.ts`
- Modify: `apps/api/src/main.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/drizzle/migrations/*` (new generated migration)
- Test: `apps/api/src/assets/assets.repository.test.ts`
- Test: `apps/api/src/assets/assets.service.test.ts`
- Test: `apps/api/src/assets/assets.controller.test.ts`

**Step 1: Write failing API tests**

Add tests for:
- `POST /api/admin/assets/upload`,
- `GET /api/admin/assets`,
- `GET /api/admin/assets/:id`,
- `DELETE /api/admin/assets/:id`.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/assets/assets.repository.test.ts
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
```
Expected: module/routes/tables missing.

**Step 3: Implement schema + module + route registration**

Implementation:
- Add `assets` and `asset_variants` tables per PRD §14.6.
- Implement repository/service/controller with tenant-aware storage.
- Register controller in both global and tenant route groups.
- Generate and review migration SQL.

**Step 4: Re-run tests and typecheck**

Run:
```bash
bun test apps/api/src/assets/assets.repository.test.ts
bun test apps/api/src/assets/assets.service.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun run --filter api typecheck
```
Expected: asset metadata API is typed and passing.

**Step 5: Commit**

```bash
git add apps/api/src/database/schema/assets.schema.ts apps/api/src/database/schema/index.ts apps/api/src/assets apps/api/src/main.ts apps/api/src/app.ts apps/api/drizzle/migrations
git commit -m "feat(api): add asset metadata domain and admin asset endpoints"
```

---

### Task 6: Worker Image Pipeline + Public Asset Delivery (P0)

**Files:**
- Create: `apps/api/src/assets/image-pipeline.ts`
- Create: `apps/api/src/assets/r2-keys.ts`
- Modify: `apps/api/src/assets/assets.service.ts`
- Modify: `apps/api/src/assets/assets.controller.ts`
- Modify: `apps/api/src/public/public.controller.ts`
- Test: `apps/api/src/assets/image-pipeline.test.ts`
- Test: `apps/api/src/assets/assets.controller.test.ts`
- Test: `apps/api/src/public/public.controller.test.ts`

**Step 1: Write failing tests for variant generation and negotiation**

Add tests for:
- upload produces expected variant metadata records,
- public endpoint serves `AVIF > WebP > original` based on `Accept`,
- response cache headers are immutable for variant URLs.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/assets/image-pipeline.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: current API lacks pipeline and public asset route.

**Step 3: Implement bounded worker pipeline**

Implementation:
- Add image processing adapter (initially behind interface; jsquash-backed implementation can be swapped/extended).
- Persist original + variants in R2 with deterministic key layout.
- Add `/api/public/assets/:id/:variant.:format` and content negotiation behavior.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/assets/image-pipeline.test.ts
bun test apps/api/src/assets/assets.controller.test.ts
bun test apps/api/src/public/public.controller.test.ts
```
Expected: upload + delivery path conforms to PRD §13 and §14.

**Step 5: Commit**

```bash
git add apps/api/src/assets/image-pipeline.ts apps/api/src/assets/r2-keys.ts apps/api/src/assets/assets.service.ts apps/api/src/assets/assets.controller.ts apps/api/src/public/public.controller.ts apps/api/src/assets/image-pipeline.test.ts apps/api/src/assets/assets.controller.test.ts apps/api/src/public/public.controller.test.ts
git commit -m "feat(media): implement variant pipeline and public asset delivery route"
```

---

### Task 7: Admin Media Field Integration (P1)

**Files:**
- Create: `apps/admin/src/features/assets/api.ts`
- Create: `apps/admin/src/features/assets/asset-picker.tsx`
- Modify: `apps/admin/src/features/entries/components/field-renderer.tsx`
- Modify: `apps/admin/src/features/entries/components/entry-form.tsx`
- Test: `apps/admin/src/features/entries/entry-create.test.tsx`
- Test: `apps/admin/src/features/entries/entry-edit.test.tsx`

**Step 1: Write failing UI tests for media field behavior**

Add tests asserting:
- `media` fields open picker/select flow instead of plain text input,
- saved payload stores asset reference shape, not raw URL strings.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
```
Expected: current media field is plain input placeholder.

**Step 3: Implement media picker flow**

Implementation:
- Add admin assets API hooks.
- Replace media input with picker dialog/search + thumbnail preview.
- Preserve backward-compatible rendering for legacy string URL values.

**Step 4: Re-run tests and typecheck**

Run:
```bash
bun test apps/admin/src/features/entries/entry-create.test.tsx
bun test apps/admin/src/features/entries/entry-edit.test.tsx
bun run --filter admin typecheck
```
Expected: entry forms support proper media references.

**Step 5: Commit**

```bash
git add apps/admin/src/features/assets/api.ts apps/admin/src/features/assets/asset-picker.tsx apps/admin/src/features/entries/components/field-renderer.tsx apps/admin/src/features/entries/components/entry-form.tsx apps/admin/src/features/entries/entry-create.test.tsx apps/admin/src/features/entries/entry-edit.test.tsx
git commit -m "feat(admin): add asset picker-based media fields"
```

---

### Task 8: Security, Plugin, and Observability Foundations (P0/P2 follow-up track)

**Files:**
- Create: `apps/api/src/auth/rbac.ts`
- Create: `apps/api/src/auth/csrf.middleware.ts`
- Create: `apps/api/src/auth/rate-limit.middleware.ts`
- Create: `apps/api/src/plugins/plugin-registry.ts`
- Create: `apps/api/src/plugins/plugin-hooks.ts`
- Create: `apps/api/src/observability/metrics.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/auth/auth.middleware.ts`
- Test: `apps/api/src/auth/auth.middleware.test.ts`
- Test: `apps/api/src/auth/rate-limit.middleware.test.ts`
- Test: `apps/api/src/plugins/plugin-registry.test.ts`

**Step 1: Write failing tests for middleware and extension hooks**

Add tests for:
- unauthorized role attempts blocked on admin mutation routes,
- write endpoints require CSRF token/session policy,
- rate limits applied per actor/tenant window,
- plugin hooks execute in deterministic order and cannot mutate context unsafely.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/auth/auth.middleware.test.ts
bun test apps/api/src/auth/rate-limit.middleware.test.ts
bun test apps/api/src/plugins/plugin-registry.test.ts
```
Expected: modules and route hooks not yet implemented.

**Step 3: Implement baseline middleware + hook scaffolding**

Implementation:
- Add RBAC guard for command/tenant admin routes.
- Add CSRF and rate-limit middleware for state-changing endpoints.
- Introduce plugin registry/hook interfaces (route/schema/AI tool extension points).
- Add minimal metrics counters and request correlation IDs.

**Step 4: Re-run tests and API typecheck**

Run:
```bash
bun test apps/api/src/auth/auth.middleware.test.ts
bun test apps/api/src/auth/rate-limit.middleware.test.ts
bun test apps/api/src/plugins/plugin-registry.test.ts
bun run --filter api typecheck
```
Expected: foundational cross-cutting controls pass.

**Step 5: Commit**

```bash
git add apps/api/src/auth/rbac.ts apps/api/src/auth/csrf.middleware.ts apps/api/src/auth/rate-limit.middleware.ts apps/api/src/plugins/plugin-registry.ts apps/api/src/plugins/plugin-hooks.ts apps/api/src/observability/metrics.ts apps/api/src/app.ts apps/api/src/auth/auth.middleware.ts apps/api/src/auth/auth.middleware.test.ts apps/api/src/auth/rate-limit.middleware.test.ts apps/api/src/plugins/plugin-registry.test.ts
git commit -m "feat(core): add security middleware, plugin hooks, and observability baseline"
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
- schedule publish/unpublish around boundary times and confirm public visibility correctness,
- confirm list and entry caches invalidate after publish/unpublish/bulk updates,
- upload image, verify variants in R2 and negotiated public delivery,
- simulate offline conflict and verify resolver receives canonical server state.

## Open Decisions

1. Entra ID migration path: full replacement of email/password now, or staged dual-provider auth.
2. Worker image processing scope: full jsquash in this milestone vs adapter with phased codec rollout.
3. Plugin sandboxing model: isolate-based runtime vs restricted hook execution in-process.
