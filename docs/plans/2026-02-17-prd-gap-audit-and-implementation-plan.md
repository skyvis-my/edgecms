# PRD Gap Audit (v2.1) Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Re-audit the current codebase against `PRD.md` (EdgeCMS v2.1) and close the remaining highest-impact gaps (image pipeline parity, plugin extensibility, and observability/security hardening) with test-first, incremental changes.

**Architecture:** Most of the PRD foundation already exists (collections/locales/relations/snapshots/scheduling/sync/AI/assets). This plan focuses on the largest remaining deltas vs PRD sections §14 (WASM image pipeline) and §16/§22 (plugin system + observability), while tightening PRD-consistent contracts and tests around those areas. Execute in dependency order: image pipeline correctness first (because it impacts public delivery), then plugin hooks (because it affects command/AI extensibility), then observability/security gaps.

**Tech Stack:** Bun, TypeScript, Cloudflare Workers (Wrangler), ElysiaJS, Drizzle ORM (D1), KV, R2, Durable Objects, Cloudflare Queues, ArkType, Vercel AI SDK, React + Vite + shadcn/ui.

---

## Gap Audit Snapshot (2026-02-17)

This is a fast code-based audit; each row links PRD section to implementation evidence and the delta.

| PRD Section | Status | Evidence (code) | Gap / Notes |
|---|---|---|---|
| §5 Content Modeling | Mostly done | `apps/api/src/collections`, `apps/api/src/database/schema/collections.schema.ts`, `apps/admin/src/features/collections` | Ensure all PRD field types/options are implemented; re-audit field-type coverage. |
| §6 Localization | Done | `apps/api/src/cache/snapshot.service.ts` (flattening), `apps/admin/src/features/entries/components/locale-switcher.tsx` | Validate locale catalog UX and required-localizable-field enforcement per PRD. |
| §7 Relationships | Mostly done | `apps/api/src/relations`, `apps/api/src/database/schema/relations.schema.ts` | Re-audit relation constraints (one-to-many, many-to-many) and admin tooling. |
| §8 Scheduled Publishing | Mostly done | `apps/api/src/scheduling/*`, `apps/api/src/cache/snapshot.service.ts` (request-time visibility), `apps/api/src/scheduling/publish-scheduler.do.ts` | Verify cache TTL + invalidation for scheduled transitions across locales/tenants. |
| §9 Database Design (schema snapshots) | Partial | `apps/api/src/database/schema/schema-snapshots.schema.ts`, `apps/api/src/sync/sync.service.ts` | Table exists and sync pull can emit schema snapshots, but nothing writes `schema_snapshots` on collection/field changes yet. |
| §10 Command Editing | Mostly done | `apps/api/src/commands/engine.ts`, `apps/api/src/shared/schemas/commands.ts`, `apps/admin/src/features/commands` | Tighten audit logging + plugin hooks integration (see §16). |
| §11 Offline-First Admin | Mostly done | `apps/api/src/sync/*`, `apps/admin/src/features/sync/*` | Re-audit conflict payload and field-merge UX on real-world shapes. |
| §12 AI Tool-Driven Editing | Partial | `apps/api/src/ai/*`, `apps/api/src/ai/workflows/*`, `apps/admin/src/features/ai/*` | Confirm PRD router strategy + AI action auditing (security/observability). |
| §14 Image Pipeline | Mostly done | `apps/api/src/assets/image-codec.ts`, `apps/api/src/assets/jsquash-wasm.ts`, `apps/api/src/assets/assets.service.ts`, `apps/api/src/public/public.service.ts` | Worker-side decode/resize/encode fallback exists for programmatic uploads; public serving supports Accept negotiation + explicit format URLs (with dotted-format aliasing for PRD compatibility). Remaining: validate in real Worker runtime + tune perf/limits. |
| §16 Plugin System | Missing/Partial | `apps/api/src/plugins/*` exists but not used; `apps/admin/src/features/plugins` is empty | Need: hook execution in command/AI pipeline, plugin manifest loading, admin UI to view/enable plugins, and a safe sandbox story. |
| §17/§18 Caching + Snapshots | Mostly done (with a correctness gap) | `apps/api/src/cache/*`, `apps/api/src/public/*`, `apps/api/src/scheduling/ttl.service.ts` | KV versioning + tag invalidation exist; correctness gap: public API accepts `populate`/`depth` and bakes them into snapshot keys (`apps/api/src/public/public.controller.ts`, `apps/api/src/public/public.service.ts`) but snapshot generation ignores them (`apps/api/src/cache/snapshot.service.ts` uses fixed relation depth). |
| §19 ArkType Unified Schemas | Partial | `packages/schemas/*`, plus `apps/api/src/shared/schemas/*` | Consolidate: eliminate duplicate schema sources; ensure UI/API/AI share one source of truth. |
| §21 Security | Partial | `apps/api/src/auth/*` (RBAC/CSRF/rate limit/Entra config), `apps/api/src/commands/*` | Add explicit audit log surfaces and AI action auditing; validate JWT/RBAC expectations vs PRD. |
| §22 Observability | Partial | `apps/api/src/observability/*`, `apps/api/src/ai/gateway/ai-gateway.service.ts` | Metrics are in-memory; add Worker-friendly sinks, scheduler logs, cache metrics, sync metrics, and AI gateway correlation by request-id. |

---

## Implementation Plan (Close Remaining High-Impact PRD Gaps)

### Task 0: Scope Lock + Baseline Audit Tests (P0)

**Files:**
- Modify: `docs/plans/2026-02-17-prd-gap-audit-and-implementation-plan.md` (only if scope changes)
- Test: `apps/api/src/tests/assets/assets.service.test.ts`
- Test: `apps/api/src/tests/assets/assets.controller.test.ts`
- Test: `apps/api/src/tests/plugins/plugin-registry.test.ts`
- Test: `apps/api/src/tests/observability/metrics.test.ts`

**Step 1: Create a dedicated worktree**

Run:
```bash
git worktree add ../edgecms-prd-gap-2026-02-17 codex/prd-gap-2026-02-17
cd ../edgecms-prd-gap-2026-02-17
```
Expected: new worktree is created and checked out.

**Step 2: Install + baseline check**

Run:
```bash
bun install
bun run check:all
```
Expected: baseline status captured (green or known failures recorded in notes).

**Step 3: Run targeted baseline tests**

Run:
```bash
bun test apps/api/src/tests/assets/assets.service.test.ts
bun test apps/api/src/tests/assets/assets.controller.test.ts
bun test apps/api/src/tests/plugins/plugin-registry.test.ts
bun test apps/api/src/tests/observability/metrics.test.ts
```
Expected: capture current behavior around the areas we will change.

**Step 4: Record audit notes**

Add a short “Baseline Notes” section at the bottom of this file with:
- failing tests (if any)
- known missing env bindings (if any)
- any PRD deltas discovered beyond §14/§16/§22

**Step 5: Commit**

No commit for this task.

---

### Task 1: Add PRD Codecs For Worker Image Decoding (P0)

PRD §14.2 requires Worker-compatible decoding of PNG/JPEG inputs.

**Files:**
- Modify: `apps/api/package.json`
- Modify: `apps/api/src/assets/image-codec.ts`
- Create: `apps/api/src/assets/jsquash-wasm.ts`
- Test: `apps/api/src/tests/assets/image-codec.test.ts`

**Step 1: Write the failing test**

In `apps/api/src/tests/assets/image-codec.test.ts`, add a test that:
- feeds a tiny PNG and JPEG fixture (as ArrayBuffer/Uint8Array)
- asserts `decode()` returns non-zero width/height and `rgba.length === width * height * 4`.

Example skeleton:
```ts
import { describe, expect, it } from 'bun:test'
import { imageCodec } from '../../assets/image-codec'

it('decodes png/jpeg into RGBA', async () => {
  const png = await Bun.file('apps/api/src/tests/assets/fixtures/tiny.png').arrayBuffer()
  const decoded = await imageCodec.decode(new Uint8Array(png))
  expect(decoded.width).toBeGreaterThan(0)
  expect(decoded.height).toBeGreaterThan(0)
  expect(decoded.rgba.length).toBe(decoded.width * decoded.height * 4)
})
```

**Step 2: Run test to verify it fails**

Run:
```bash
bun test apps/api/src/tests/assets/image-codec.test.ts
```
Expected: FAIL (current codec stub returns fake data).

**Step 3: Add PRD-required codec deps**

Run:
```bash
bun add --filter edgecms-api @jsquash/png @jsquash/jpeg
```
Expected: dependencies added to `apps/api/package.json` and lock updated.

**Step 4: Implement Worker-safe WASM init + decode**

Implementation outline:
- Add `apps/api/src/assets/jsquash-wasm.ts` to load codec wasm files as ArrayBuffer and memoize `init*()` per codec (module-level promise).
- Update `apps/api/src/assets/image-codec.ts` to:
  - detect mime type (sniff via signature bytes for PNG/JPEG/WebP/AVIF; fall back to `input.mimeType` when available)
  - call `decode` from `@jsquash/png`, `@jsquash/jpeg`, `@jsquash/webp`, `@jsquash/avif` accordingly
  - return `{ width, height, rgba }` where rgba is `ImageData.data`.

Minimal approach (pseudocode):
```ts
import pngDecode, { init as initPngDecode } from '@jsquash/png/decode'
import jpegDecode, { init as initJpegDecode } from '@jsquash/jpeg/decode'
import webpDecode, { init as initWebpDecode } from '@jsquash/webp/decode'
import avifDecode, { init as initAvifDecode } from '@jsquash/avif/decode'

export const imageCodec = {
  async decode(bytes: Uint8Array): Promise<DecodedImage> {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    const kind = sniff(buffer)
    await initOnce(kind)
    const imageData = await decoder(kind)(buffer)
    return { width: imageData.width, height: imageData.height, rgba: imageData.data }
  },
}
```

**Step 5: Re-run tests**

Run:
```bash
bun test apps/api/src/tests/assets/image-codec.test.ts
```
Expected: PASS.

**Step 6: Commit**

Run:
```bash
git add apps/api/package.json bun.lock apps/api/src/assets/image-codec.ts apps/api/src/assets/jsquash-wasm.ts apps/api/src/tests/assets/image-codec.test.ts
git commit -m "feat(assets): add jsquash png/jpeg decode for Worker image pipeline"
```

---

### Task 2: Implement PRD Worker Resize + Encode (WebP + Optional AVIF) (P0)

PRD §14.3–§14.5 requires resize + encode variants in-Worker when client doesn’t provide them.

**Files:**
- Modify: `apps/api/src/assets/image-codec.ts`
- Modify: `apps/api/src/assets/image-pipeline.ts`
- Modify: `apps/api/src/assets/assets.service.ts`
- Test: `apps/api/src/tests/assets/assets.service.test.ts`
- Test: `apps/api/src/tests/assets/image-pipeline.test.ts`

**Step 1: Write failing tests**

1) In `apps/api/src/tests/assets/image-pipeline.test.ts`: assert `planVariants()` matches PRD variant set and formats (`thumbnail/small/medium/large` and `webp` + optional `avif`).

2) In `apps/api/src/tests/assets/assets.service.test.ts`: add a test that uploads a JPEG/PNG with no `variants` in the request body and asserts:
- variants are created in D1 for `webp` (and `avif` when supported)
- the R2 objects for those variants exist and have `Content-Type: image/webp` / `image/avif`
- variant `fileSize`, `width`, `height` are populated.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/tests/assets/image-pipeline.test.ts
bun test apps/api/src/tests/assets/assets.service.test.ts
```
Expected: FAIL (current server generates rows but uses original bytes, not encoded variants).

**Step 3: Implement resize + encode**

Implementation outline:
- Extend `apps/api/src/assets/image-codec.ts` with:
  - `resize(imageData, width, height)` using `@jsquash/resize`
  - `encodeWebp(imageData, opts)` using `@jsquash/webp/encode`
  - `encodeAvif(imageData, opts)` using `@jsquash/avif/encode`
  - memoized WASM init for each encode module.
- Update `apps/api/src/assets/assets.service.ts` upload path:
  - if client provides `variants[*].contentBase64` use those (client-optimized)
  - else (or per-variant missing), generate variants in Worker using codec pipeline:
    - decode original
    - resize to PRD max dimension
    - encode webp quality 80
    - encode avif quality 50 when enabled (feature flag via env, or runtime detect)
- Enforce PRD max upload size (10MB) at controller/service level.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/tests/assets/image-pipeline.test.ts
bun test apps/api/src/tests/assets/assets.service.test.ts
```
Expected: PASS.

**Step 5: Commit**

Run:
```bash
git add apps/api/src/assets/image-codec.ts apps/api/src/assets/image-pipeline.ts apps/api/src/assets/assets.service.ts apps/api/src/tests/assets/image-pipeline.test.ts apps/api/src/tests/assets/assets.service.test.ts
git commit -m "feat(assets): generate webp/avif variants in Worker when missing"
```

---

### Task 3: Wire Accept Negotiation Into Public Asset Serving (P0)

PRD §14.5 requires `Accept` negotiation (AVIF > WebP > original).

**Files:**
- Modify: `apps/api/src/public/public.controller.ts`
- Modify: `apps/api/src/public/public.service.ts`
- Create: `apps/api/src/public/public-assets-path-normalizer.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/src/tests/public/public.controller.test.ts`

**Step 1: Write failing tests**

In `apps/api/src/tests/public/public.controller.test.ts`, add tests asserting:
- request with `Accept: image/avif` serves `image/avif` when variant exists
- request with `Accept: image/webp` serves `image/webp`
- request with no Accept serves original mime type.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/tests/public/public.controller.test.ts
```
Expected: FAIL (missing `CDN-Cache-Control` and/or explicit format routing).

**Step 3: Implement negotiated + explicit routes (framework-safe)**

Implementation outline:
- Add a new public route:
  - `GET /api/public/assets/:id/:variant` (no `.format`)
  - uses `assetsService.resolvePublicVariant(db, id, variant, request.headers.get('accept'))`
  - fetches the resolved `key` from R2 and returns with the resolved `contentType`.
- Add an explicit route for cache-stable direct addressing:
  - `GET /api/public/assets/:id/:variant/:format`
- Add a request-path alias so PRD-style dotted URLs keep working:
  - Rewrite `GET /api/public/assets/:id/:variant.:format` → `GET /api/public/assets/:id/:variant/:format`
  - Also support tenant-scoped form: `/api/tenants/:tenantSlug/api/public/assets/:id/:variant.:format`

**Note:** Elysia `CloudflareAdapter` currently cannot register both `/assets/:variant` and `/assets/:variant.:format`
without a routing conflict in memoirist, so we keep the PRD URL shape via request rewriting instead of direct route
registration.

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/tests/public/public.controller.test.ts
```
Expected: PASS.

**Step 5: Commit**

Run:
```bash
git add apps/api/src/public/public.controller.ts apps/api/src/public/public.service.ts apps/api/src/public/public-assets-path-normalizer.ts apps/api/src/app.ts apps/api/src/tests/public/public.controller.test.ts
git commit -m "feat(public/assets): add Accept-negotiated asset variant endpoints"
```

---

### Task 4: Integrate Plugin Hooks Into Command + AI Pipelines (P0)

PRD §16 expects lifecycle hooks and AI tool extensibility; current plugin registry is not wired into runtime.

**Files:**
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/ai/ai.service.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/plugins/plugin-hooks.ts`
- Test: `apps/api/src/tests/plugins/plugin-engine.integration.test.ts`

**Step 1: Write failing integration tests**

In `apps/api/src/tests/plugins/plugin-engine.integration.test.ts`, assert:
- `beforeCommand` is called before a command executes
- `afterCommand` is called after success/failure (include outcome in ctx)
- `beforeAiCommand` is called before AI generation/execution.

**Step 2: Run tests to verify failure**

Run:
```bash
bun test apps/api/src/tests/plugins/plugin-engine.integration.test.ts
```
Expected: FAIL (hooks aren’t executed).

**Step 3: Extend hook context**

Update `apps/api/src/plugins/plugin-hooks.ts` to include the minimal PRD-relevant context:
- `tenantSlug?`, `tenantId?`
- `actorId?`, `actorRole?`
- `commandType?`, `commandPayload?`
- `aiPromptHash?`, `aiTier?`
- `outcome?` (success/failed + error code)

**Step 4: Wire hooks in runtime**

Implementation outline:
- In `apps/api/src/commands/engine.ts`, call:
  - `pluginRegistry.execute('beforeCommand', ctx)`
  - execute command
  - `pluginRegistry.execute('afterCommand', ctxWithOutcome)`
- In `apps/api/src/ai/ai.service.ts`, call:
  - `pluginRegistry.execute('beforeAiCommand', ctx)`
  - then generate/execute AI.
- In `apps/api/src/app.ts`, load plugin manifests from an env-configured JSON string (default empty):
  - `EDGE_PLUGINS_JSON='[{\"name\":\"my-plugin\"}]'`
  - `loadPlugins(JSON.parse(env.EDGE_PLUGINS_JSON ?? '[]'))`

**Step 5: Re-run tests**

Run:
```bash
bun test apps/api/src/tests/plugins/plugin-engine.integration.test.ts
```
Expected: PASS.

**Step 6: Commit**

Run:
```bash
git add apps/api/src/commands/engine.ts apps/api/src/ai/ai.service.ts apps/api/src/app.ts apps/api/src/plugins/plugin-hooks.ts apps/api/src/tests/plugins/plugin-engine.integration.test.ts
git commit -m "feat(plugins): execute plugin hooks for commands and AI"
```

---

### Task 5: Add Minimal Plugin Admin UI Shell (P1)

PRD §16 includes admin UI extensibility; we’ll start with visibility and enable/disable state (no sandbox yet).

**Files:**
- Create: `apps/api/src/plugins/plugins.controller.ts`
- Modify: `apps/api/src/app.ts`
- Create: `apps/admin/src/features/plugins/index.ts`
- Create: `apps/admin/src/features/plugins/pages/overview.tsx`
- Modify: `apps/admin/src/routes/*` (where feature routes are registered)
- Test: `apps/api/src/tests/plugins/plugins.controller.test.ts`
- Test: `apps/admin/src/features/plugins/plugins.test.tsx`

**Step 1: Write failing API test**

Add `GET /api/admin/plugins` returning:
```ts
{ success: true, data: { plugins: [{ name: string, enabled: boolean }] } }
```

**Step 2: Implement API controller**

Implement a controller that reads plugin manifests + enabled flags from D1 (or env-only initially), returning a list for the UI.

**Step 3: Write failing admin UI test**

Render plugins overview page; assert it renders list, and toggling calls the API.

**Step 4: Implement UI**

Simple table + toggle; no sandbox or dynamic code loading yet.

**Step 5: Run tests**

Run:
```bash
bun test apps/api/src/tests/plugins/plugins.controller.test.ts
bun test apps/admin/src/features/plugins/plugins.test.tsx
```
Expected: PASS.

**Step 6: Commit**

Commit message:
```bash
git commit -m "feat(plugins): add minimal admin plugin visibility UI"
```

---

### Task 6: Observability PRD Parity Pass (P1)

PRD §22 expects tracing + cache/scheduler/sync/AI logs and metrics.

**Files:**
- Modify: `apps/api/src/observability/metrics.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/scheduling/publish-scheduler.do.ts`
- Modify: `apps/api/src/sync/sync.controller.ts`
- Modify: `apps/api/src/ai/gateway/ai-gateway.service.ts`
- Test: `apps/api/src/tests/observability/metrics.test.ts`

**Step 1: Write failing tests for request-id correlation and metric labels**

Add assertions that:
- request-id is set on responses
- metrics increment with useful labels (route class, tenant scope, outcome)

**Step 2: Implement metric sinks**

Implement a sink interface so production can forward to:
- `console.log` structured logs for Workers
- (optional) Cloudflare Analytics Engine (if enabled in env)

**Step 3: Add scheduler + sync + AI structured logs**

Add structured logs that include `x-request-id` (or scheduler execution id), tenant scope, and relevant ids.

**Step 4: Run tests**

Run:
```bash
bun test apps/api/src/tests/observability/metrics.test.ts
```
Expected: PASS.

**Step 5: Commit**

```bash
git commit -m "feat(observability): add request-id correlation and structured metrics/logs"
```

---

### Task 7: ArkType Single Source Of Truth Cleanup (P2)

PRD §19 wants UI/API/AI/sync to share unified schemas; currently both `packages/schemas` and `apps/api/src/shared/schemas` exist.

**Files:**
- Modify: `packages/schemas/src/*`
- Modify: `apps/api/src/shared/schemas/*` (reduce or re-export)
- Modify: `apps/admin/src/*` where needed
- Test: `packages/schemas/src/__tests__/commands.test.ts`

**Step 1: Audit schema duplication**

List duplicates between `packages/schemas` and `apps/api/src/shared/schemas`.

**Step 2: Move or re-export**

Preferred approach:
- make `apps/api/src/shared/schemas/*` re-export from `@edgecms/schemas`
- migrate import paths gradually.

**Step 3: Run typecheck + tests**

Run:
```bash
bun run typecheck
bun test packages/schemas/src/__tests__/commands.test.ts
```
Expected: PASS.

**Step 4: Commit**

```bash
git commit -m "refactor(schemas): converge API/UI/AI on @edgecms/schemas"
```

---

### Task 8: Persist Schema Snapshots On Collection Changes (P1)

PRD §9/§19 and offline-first sync expect schema snapshots to be generated and distributed. Today, sync pull can include snapshots but nothing writes `schema_snapshots`.

**Files:**
- Create: `apps/api/src/schema-snapshots/schema-snapshots.repository.ts`
- Create: `apps/api/src/schema-snapshots/schema-snapshots.service.ts`
- Modify: `apps/api/src/collections/collections.service.ts`
- Test: `apps/api/src/tests/sync/schema-snapshot-write.test.ts`

**Step 1: Write failing test**

In `apps/api/src/tests/sync/schema-snapshot-write.test.ts`, assert that:
- `collectionsService.create()` writes a `schema_snapshots` row
- `collectionsService.update()` writes a new snapshot with incremented `schemaVersion`

Minimal skeleton:
```ts
import { describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { collectionsService } from '@/collections/collections.service'

it('writes schema snapshot on collection create', async () => {
  const db = makeDbMock()
  const res = await collectionsService.create(db as unknown as Database, {
    name: 'Posts',
    fields: [],
  })
  expect(res.success).toBe(true)
  expect(db.insert).toHaveBeenCalled()
})
```

**Step 2: Run test to verify failure**

Run:
```bash
bun test apps/api/src/tests/sync/schema-snapshot-write.test.ts
```
Expected: FAIL (no snapshot insert today).

**Step 3: Implement snapshot writer**

Implementation outline:
- `schemaSnapshotsService.writeSnapshot(db, tenantId)`:
  - reads all collections for the tenant
  - computes `schemaVersion = previous + 1` (or 1 if none)
  - inserts into `schema_snapshots` with payload `{ collections: [...] }`
- Call it at the end of `collectionsService.create/update/delete` (non-blocking if desired, but should be reliable for sync).

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/tests/sync/schema-snapshot-write.test.ts
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/schema-snapshots/schema-snapshots.repository.ts apps/api/src/schema-snapshots/schema-snapshots.service.ts apps/api/src/collections/collections.service.ts apps/api/src/tests/sync/schema-snapshot-write.test.ts
git commit -m "feat(sync): write schema snapshots on collection mutations"
```

---

### Task 9: Make Snapshots Honor Public `populate` / `depth` Query (P1)

PRD §7/§18 expects relation resolution depth to match query intent and be reflected in the snapshot key. Today `populate`/`depth` affect cache keys but not payload generation.

**Files:**
- Modify: `apps/api/src/cache/snapshot.service.ts`
- Modify: `apps/api/src/public/public.service.ts`
- Test: `apps/api/src/tests/public/public.service.snapshot-params.test.ts`

**Step 1: Write failing test**

In `apps/api/src/tests/public/public.service.snapshot-params.test.ts`, assert:
- `getCollectionEntry(... depth=1)` generates a snapshot where relations are populated only to depth 1
- `getCollectionEntry(... depth=3)` generates a snapshot where relations are populated to depth 3 (bounded)

If relation payload shape is hard to assert, assert that `relationsResolver.populate` is called with the requested depth.

**Step 2: Run test to verify failure**

Run:
```bash
bun test apps/api/src/tests/public/public.service.snapshot-params.test.ts
```
Expected: FAIL (snapshot service uses fixed depths regardless of input).

**Step 3: Thread parameters through**

Implementation outline:
- Extend `snapshotService.generateEntrySnapshot(...)` and `.generateListSnapshot(...)` with optional `resolveDepth` and `populateFields` arguments.
- Update `publicService.getCollectionEntry` to pass `depth` and parsed `populateParam` through to snapshot generation.
- Keep strict bounds: `depth` max 3 (already enforced in controller).

**Step 4: Re-run tests**

Run:
```bash
bun test apps/api/src/tests/public/public.service.snapshot-params.test.ts
```
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/cache/snapshot.service.ts apps/api/src/public/public.service.ts apps/api/src/tests/public/public.service.snapshot-params.test.ts
git commit -m "fix(public): honor populate/depth in snapshot generation"
```

---

## Execution Choice

Plan complete and saved to `docs/plans/2026-02-17-prd-gap-audit-and-implementation-plan.md`.

Two execution options:

1. Subagent-Driven (this session) using superpowers:subagent-driven-development (fast iteration, review between tasks)
2. Parallel Session (separate) using superpowers:executing-plans (worktree-based, task-by-task checkpoints)

Chosen: **Option 1 (in-session execution)**.

## Baseline Notes (2026-02-17)

- Verified `bun run check:all` is green locally (2026-02-17).
- Public asset routing uses request rewriting for dotted formats due to memoirist path-parameter conflicts under the Cloudflare adapter.
- jSquash WASM init is preloaded in tests to avoid Bun `fetch(file://...)`/MIME flakiness (e.g. `Body already used`, wasm fetch failures) via `apps/api/src/assets/jsquash-wasm.ts`.
- `apps/api` explicitly depends on `wasm-feature-detect` so Worker/Bun init logic can follow `@jsquash/webp` SIMD and `@jsquash/avif` threads selection paths deterministically.
