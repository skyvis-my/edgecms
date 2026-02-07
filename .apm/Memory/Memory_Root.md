# EdgeCMS – APM Memory Root
**Memory Strategy:** Dynamic-MD
**Manager Handoffs:** 0
**Project Overview:** Large rewrite of an existing monorepo into EdgeCMS — an AI-native, offline-first headless CMS built on the Cloudflare Workers ecosystem. Phase 1 scope covers: core CMS (collections, entries), relationships, per-field localization, command-based editing engine, multi-tier caching with snapshots, offline-first sync, and scheduled publishing. Tech stack: ElysiaJS on CF Workers, D1/Drizzle, KV/CDN caching, R2 storage, ArkType validation, better-auth, React/Vite/shadcn admin, Dexie for offline, Biome for linting.

## Phase 1 – Foundation & Infrastructure Summary

**Outcome:** All 8 tasks completed successfully. Full project foundation established: Cloudflare infrastructure provisioned, monorepo tooling unified with Biome, clean ElysiaJS CMS Worker running, D1/Drizzle migration infrastructure ready, better-auth integrated (backend + frontend), shared ArkType schemas defined, and admin SPA served from CMS Worker with auth flows working end-to-end.

**Notes:**
- `compatibility_date >= 2025-06-01` required in wrangler.toml for Elysia's CloudflareAdapter (Task 1.3). Scheduler wrangler.toml still has old date — to be addressed in Phase 8.
- Elysia `redirect()` doesn't work on CF Workers — use `Response.redirect()` with absolute URLs (Task 1.3).
- Workers Static Assets + ElysiaJS requires `run_worker_first = ["/api/*"]` in wrangler.toml (Task 1.7).
- Per-request auth instance pattern needed on CF Workers since D1 bindings require request context (Task 1.5).
- Semicolons unified to `asNeeded` (no semicolons) across monorepo (Task 1.2).
- Forgot-password still mocked; NavUser uses hardcoded data — deferred items (Task 1.8).
- ArkType v2 patterns documented: `type()`, `type.infer`, string constraints, `.or()`, `.array()` (Task 1.6).

**Agents Involved:** Agent_Infra, Agent_Backend_Foundation, Agent_Frontend_Core

**Task Memory Logs:**
- Task_Log_01_01_Cloudflare_Infrastructure_Provisioning.md - Success
- Task_Log_01_02_Monorepo_Tooling_Standardization.md - Success
- Task_Log_01_03_ElysiaJS_CMS_Worker_Setup.md - Success
- Task_Log_01_04_D1_Database_Drizzle_Foundation.md - Success
- Task_Log_01_05_Better_Auth_Backend_Integration.md - Success
- Task_Log_01_06_Shared_ArkType_Schema_Foundation.md - Success
- Task_Log_01_07_Admin_Build_Pipeline_Worker_Serving.md - Success
- Task_Log_01_08_Admin_Auth_Client_Integration.md - Success

## Phase 2 – Collections & Entries Summary

**Outcome:** All 4 tasks completed successfully. Core CMS content modeling is fully operational: D1 schemas for collections/entries/entry_versions, full CRUD REST API with auth-protected endpoints, admin Collection Manager with dynamic field editor, and admin Entry Editor with dynamic form rendering based on collection schemas.

**Notes:**
- Two timestamp strategies coexist: auth tables use integer (unix ms), content tables use text (ISO 8601). Downstream consumers must be aware (Task 2.1).
- Elysia `betterAuthPlugin` must be `.use()`'d in each controller instance for the `auth` macro — macros are scoped per Elysia instance (Task 2.2).
- Entry version snapshots created only on update (not initial create) to avoid unique constraint violations (Task 2.2).
- Controllers use TypeBox (`t`) for request validation; ArkType schemas remain for cross-boundary/shared validation (Task 2.2).
- Centralized axios API client created at `src/lib/api-client.ts` with response envelope unwrapping — all future features should use this (Task 2.3).
- First TanStack Query hooks established with query key factory pattern — follow `collectionsKeys`/`entriesKeys` pattern (Task 2.3/2.4).
- Field renderer registry maps all 8 field types to UI components; `media` and `relation` are placeholders for Phase 3+ (Task 2.4).
- Dynamic columns in entry list show first 3 fields to avoid overflow (Task 2.4).

**Agents Involved:** Agent_Backend_Foundation, Agent_Frontend_Core

**Task Memory Logs:**
- Task_Log_02_01_Collections_Entries_D1_Schema.md - Success
- Task_Log_02_02_Collections_Entries_CRUD_API.md - Success
- Task_Log_02_03_Collection_Manager_Admin_UI.md - Success
- Task_Log_02_04_Entry_Editor_Admin_UI.md - Success

## Phase 3 – Relationships Summary

**Outcome:** All 3 tasks completed successfully. Full relationship system operational: relations D1 table with cascade deletes and cardinality constraints, link/unlink/query API endpoints, populate resolver with recursive depth limiting and circular reference prevention, and admin relation picker with searchable combobox integrated into the entry form field renderer.

**Notes:**
- Relations schema placed in `database/schema/` (not `relations/`) to match Drizzle Kit discovery convention (Task 3.1).
- Populate resolver uses visited set to prevent infinite loops from circular many-to-many references (Task 3.1).
- Populate depth clamped 1-3 for safety; accepts comma-separated field names (Task 3.2).
- Relation fields require `targetCollectionId` and `relationType` in `field.options` — error shown if missing (Task 3.3).
- For new entries (no entryId), relations tracked locally — links created after entry save is a deferred enhancement (Task 3.3).

**Agents Involved:** Agent_Backend_Features, Agent_Frontend_Advanced

**Task Memory Logs:**
- Task_Log_03_01_Relations_D1_Schema_Service.md - Success
- Task_Log_03_02_Relations_API_Endpoints.md - Success
- Task_Log_03_03_Relationship_Admin_UI.md - Success

## Phase 4 – Per-field Localization Summary

**Outcome:** All 2 tasks completed successfully. Locale-aware content system operational: collections validate locale configuration, entries store localizable fields as `{ locale: value }` objects, GET endpoints support `?locale=xx` flattening with fallback to defaultLocale, and admin entry form has locale switcher with missing translation indicators.

**Notes:**
- Mixed field storage: localizable fields as `{ en: "value" }`, non-localizable as plain values in same entry data object.
- Locale flattening falls back to defaultLocale, then null, if requested locale missing for a field.
- Slug generation uses defaultLocale's value for localized title/name fields.
- Collection form already had locale config fields from Phase 2; verified working correctly.

**Agents Involved:** Agent_Backend_Features, Agent_Frontend_Advanced

**Task Memory Logs:**
- Task_Log_04_01_Localization_Backend_Service.md - Success
- Task_Log_04_02_Localization_Admin_UI.md - Success

## Phase 5 – Command Engine Summary

**Outcome:** All 5 tasks completed successfully. Full command-based mutation system operational: ArkType schemas for all command types, deterministic engine with handler routing and audit logging, dry-run with field-level diff computation, single POST /api/admin/commands endpoint, and admin fully migrated to command-based mutations with diff preview.

**Notes:**
- D1 doesn't support true SQL rollback; transaction handler executes sequentially and reports partial failures (Task 5.2).
- Dry-run pathway is fully isolated — handlers never called when dryRun=true (Task 5.3).
- actor.userId overridden server-side with authenticated session user — client cannot impersonate (Task 5.4).
- VERSION_CONFLICT→409, NOT_FOUND→404, VALIDATION_ERROR→400 status mapping (Task 5.4).
- Optimistic version tracking integrated into update flow for concurrent modification detection (Task 5.5).

**Agents Involved:** Agent_Backend_Features, Agent_Frontend_Core

**Task Memory Logs:**
- Task_Log_05_01_Command_Type_Definitions.md - Success
- Task_Log_05_02_Command_Execution_Engine.md - Success
- Task_Log_05_03_Dry_Run_Diff_Service.md - Success
- Task_Log_05_04_Command_API_Endpoint.md - Success
- Task_Log_05_05_Admin_Command_Integration.md - Success

## Phase 6 – Caching & Snapshots Summary

**Outcome:** All 3 tasks completed successfully. Multi-tier caching system operational: snapshot generator produces pre-computed JSON with resolved relations and flattened locale fields, KV storage with versioned keys and tag-based invalidation wired into command engine, and public read-only API with CDN cache headers serving cached snapshots.

**Notes:**
- Versioned key strategy: increment version counter to invalidate, old keys expire via TTL (Task 6.2).
- Invalidation is non-blocking: failures logged but don't fail commands (Task 6.2).
- Multi-tier cache: KV 1hr → CDN 5min → Browser 1min with stale-while-revalidate 5min (Task 6.3).
- Snapshot keys include pagination params for per-page caching (Task 6.3).
- Public API endpoints: `/api/public/:collection`, `/api/public/:collection/:idOrSlug`, `/api/public/singleton/:collection` (Task 6.3).

**Agents Involved:** Agent_Backend_Platform

**Task Memory Logs:**
- Task_Log_06_01_Snapshot_Generation_Service.md - Success
- Task_Log_06_02_KV_Storage_Invalidation.md - Success
- Task_Log_06_03_Public_API_CDN_Caching.md - Success

## Phase 7 – Offline Sync Summary

**Outcome:** All 4 tasks completed successfully (7.1+7.2 dispatched in parallel). Full offline-first sync system operational: change_log table with cursor-based protocol, pull/push sync endpoints with conflict detection, Dexie IndexedDB local store with 5 tables, bidirectional sync engine with push-before-pull strategy and exponential backoff, auto-scheduling (30s + reconnect), Zustand sync state store, and conflict resolution UI with per-field merge controls.

**Notes:**
- Change log uses auto-increment sequence as sync cursor (Task 7.1).
- Push-before-pull strategy: local changes sent before fetching server updates (Task 7.3).
- Exponential backoff: 1s→2s→4s→8s→16s→max 60s on failures (Task 7.3).
- Dexie live queries (`useLiveQuery`) provide reactive conflict tracking (Task 7.4).
- dexie-react-hooks@4.2.0 added for reactive queries (Task 7.4).

**Agents Involved:** Agent_Backend_Platform, Agent_Frontend_Advanced

**Task Memory Logs:**
- Task_Log_07_01_Sync_Backend_Change_Log.md - Success
- Task_Log_07_02_Dexie_Local_Store.md - Success
- Task_Log_07_03_Sync_Engine_Client.md - Success
- Task_Log_07_04_Conflict_Resolution_UI.md - Success

## Review Stage 1 – Multi-Tenant Review Summary

**Outcome:** All 2 tasks completed successfully. Full-stack multi-tenant code review covering backend (tenants, middleware, provisioning, cache isolation) and frontend (tenant switcher, management pages, API client interceptor, routing). 9 backend issues fixed (3 critical runtime bugs, 4 important functionality gaps, 2 minor improvements). 6 frontend issues fixed (duplicate code, imprecise routing, broken mocks, lint). 56 new tests added (42 backend, 14 frontend). Combined review summary at `docs/reviews/multi-tenant.md`.

**Notes:**
- **Critical fix:** Provisioning service used `node:fs/promises` and `node:path` (incompatible with CF Workers runtime). Replaced with HTTP API-based migration runner with idempotent `_migrations` table tracking.
- **Critical fix:** R2 bucket creation used wrong HTTP method (`PUT` → `POST`). Deprovision didn't clean up DB records.
- **Critical fix:** `tenantsController` was never registered in `main.ts` — all tenant CRUD routes were unreachable.
- **Architectural gap (RBAC):** No super-admin role check on tenant management routes (backend or frontend). `verifyTenantMembership()` exists but is never called. Documented for future work.
- **Architectural gap (binding isolation):** `resolveTenantBindings()` falls back to shared static bindings. True per-tenant D1/KV/R2 isolation not yet wired.
- **Dead code:** `useCurrentTenantSlug` hook defined but never imported. Two API client libraries coexist (Axios + Eden).
- **Pre-existing issues:** 161 backend test failures in non-tenant files (entries, relations); 20+ frontend test failures in AI/scheduling features.

**Agents Involved:** Platform_Review

**Task Memory Logs:**
- Task_Log_01_01_Backend_Multi_Tenant_Review.md - Success
- Task_Log_01_02_Frontend_Multi_Tenant_Review.md - Success
