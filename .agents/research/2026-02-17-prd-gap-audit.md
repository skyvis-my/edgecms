# Research: PRD v2.1 Gap Audit (EdgeCMS)

**Date:** 2026-02-17
**Backend:** inline (no spawn available)
**Scope:** Compared `PRD.md` sections against current implementation in `apps/api` + `apps/admin` to identify what is implemented, what is partial, and what is missing.

## Summary

EdgeCMS already implements most of PRD Phase 1 foundations: collections/fields, per-field localization, relations, command engine with diff + dry-run, offline-first sync (Dexie queue + cursor pull), scheduled publishing (request-time visibility + dynamic TTL + DO alarms), KV snapshot caching with tag invalidation, assets metadata + variants storage, and AI command generation via ArkType tool schemas + Vercel AI SDK.

Remaining high-impact PRD gaps are concentrated in Worker-side image processing parity (§14), plugin runtime integration and extensibility (§16), schema snapshot generation for offline sync (§9/§19), and a correctness mismatch where public `populate`/`depth` affects cache keys but not snapshot generation (§18).

## Key Files

| File | Purpose |
|------|---------|
| `PRD.md` | Product requirements source of truth. |
| `apps/api/src/app.ts` | Elysia app wiring; auth/CSRF/rate-limit; controller registration; `loadPlugins([])` placeholder. |
| `apps/api/src/database/schema/collections.schema.ts` | Collection model incl. `fields`, locales, singleton flag. |
| `apps/api/src/database/schema/entries.schema.ts` | Entries incl. `status`, `publish_at`, `unpublish_at`, and `entry_versions`. |
| `apps/api/src/commands/engine.ts` | Command execution (incl. transaction); audit + change log write; tag invalidation. |
| `apps/api/src/sync/sync.service.ts` | Cursor pull; conflict handling; ensures schema snapshot change is emitted if schema snapshots exist. |
| `apps/api/src/scheduling/publish-scheduler.do.ts` | DO alarms; executes publish/unpublish; bumps KV versions by collection+locale. |
| `apps/api/src/public/public.controller.ts` | Public endpoints incl. `populate` and `depth` query params. |
| `apps/api/src/public/public.service.ts` | Snapshot keying + KV caching; uses `populate`/`depth` in cache keys but snapshot generation ignores them. |
| `apps/api/src/cache/snapshot.service.ts` | Snapshot generation; localization flatten; relation populate is currently fixed-depth. |
| `apps/api/src/assets/assets.service.ts` | Asset upload; stores variants; if client omits variant bytes, Worker stores original bytes as variant (PRD mismatch). |
| `apps/api/src/assets/image-codec.ts` | Worker codec shim currently stubbed (no real decode/resize/encode). |
| `apps/api/src/plugins/*` | Minimal hook registry/loader; not invoked in command/AI pipeline. |
| `apps/admin/src/features/sync/*` | Offline-first local DB (Dexie), command queue, sync engine, conflict UI. |
| `apps/admin/src/features/ai/*` | AI command UI (chat/palette/workflows). |
| `apps/admin/src/features/assets/*` | Client-side upload pipeline + offline media queue; variants produced via canvas today. |

## Findings (PRD Section Mapping)

### Implemented / Mostly Implemented

- §5 Content modeling: collections stored with JSON field definitions, singleton support.
- §6 Localization: localizable fields stored as `{ locale: value }`; public snapshots flatten to requested locale.
- §7 Relationships: normalized relations + snapshot-time resolution exists.
- §8 Scheduling: entry status lifecycle + request-time visibility filtering + dynamic TTL + DO invalidation exists.
- §10 Command engine: envelopes, dry-run diff, audit log + processed commands + change log exist.
- §11 Offline-first: local store + queued commands + cursor sync; conflict surfaces exist.
- §12 AI command generation: ArkType tool schemas -> Zod; tier router + AI gateway abstractions exist.
- §17/§18 Cache: KV versioning + tag invalidation; CDN caching headers set with SWR.

### Partial / Missing (High Impact)

- §14 Image pipeline: Worker-side fallback is not real today.
  - `apps/api/src/assets/image-codec.ts` is a stub.
  - `apps/api/src/assets/assets.service.ts` will write variants even when client does not provide variant bytes, but those variants contain original bytes (not resized/encoded).
  - This deviates from PRD’s “Worker-side fallback via WASM codecs”.

- §16 Plugin system: plugin registry exists but is not integrated.
  - `apps/api/src/plugins/*` provides `beforeCommand/afterCommand/beforeAiCommand` hooks.
  - `apps/api/src/app.ts` loads an empty manifest list.
  - Hooks are not executed from `apps/api/src/commands/engine.ts` or `apps/api/src/ai/ai.service.ts`.

- §9/§19 Schema snapshots: table exists, but no writer.
  - `apps/api/src/database/schema/schema-snapshots.schema.ts` exists.
  - `apps/api/src/sync/sync.service.ts` can emit schema snapshots if they exist, but collection changes do not create them.

- §18 Snapshot query parity: `populate`/`depth` mismatch.
  - `apps/api/src/public/public.controller.ts` accepts `populate` and `depth` for entry queries.
  - `apps/api/src/public/public.service.ts` includes `populateParam`/`depth` in KV snapshot keys.
  - `apps/api/src/cache/snapshot.service.ts` currently generates snapshots with fixed relation depths and ignores `populateParam`/`depth`, so cache keys can differ while payload is identical or incorrect per request.

## Recommendations

1. Close §14 Worker image pipeline parity first: implement jsquash-based decode/resize/encode and make upload generate real variants when client variants are missing.
2. Wire plugin hooks into command + AI pipelines; add a minimal admin surface for visibility/enablement (sandboxing can be deferred but should be designed).
3. Add schema snapshot writer on collection mutations so offline sync has a reliable schema stream.
4. Fix snapshot generation to honor `populate`/`depth` (or remove those query params if not supported yet).

