# EdgeCMS – APM Implementation Plan
**Memory Strategy:** Dynamic-MD
**Last Modification:** Plan creation by the Setup Agent.
**Project Overview:** Large rewrite of an existing monorepo into EdgeCMS — an AI-native, offline-first headless CMS built on the Cloudflare Workers ecosystem. Phase 1 scope covers: core CMS (collections, entries), relationships, per-field localization, command-based editing engine, multi-tier caching with snapshots, offline-first sync, and scheduled publishing. Tech stack: ElysiaJS on CF Workers, D1/Drizzle, KV/CDN caching, R2 storage, ArkType validation, better-auth, React/Vite/shadcn admin (served from CMS Worker), Dexie for offline, Biome for linting. Architecture: vertical feature slices with backend API and frontend admin per feature.

## Phase 1: Foundation & Infrastructure

### Task 1.1 – Cloudflare Infrastructure Provisioning - Agent_Infra
**Objective:** Provision all Cloudflare resources and configure Wrangler for the CMS and Scheduler Workers.
**Output:** `apps/api/wrangler.toml` and `apps/api/wrangler.scheduler.toml` with all resource bindings.
**Guidance:** User must authenticate via `wrangler login` before resource creation. Separate wrangler configs for CMS Worker and Scheduler Worker.

1. Ensure Cloudflare account access — user runs `wrangler login` to authenticate CLI
2. Create D1 database, KV namespace, and R2 bucket via Wrangler CLI commands
3. Configure `apps/api/wrangler.toml` for CMS Worker with all resource bindings (D1, KV, R2), compatibility flags, and environment settings (dev/staging/production)
4. Create `apps/api/wrangler.scheduler.toml` for the Scheduler Worker with D1 and KV bindings and cron trigger placeholder

### Task 1.2 – Monorepo Tooling Standardization - Agent_Infra
**Objective:** Replace ESLint + Prettier in admin with Biome; unify linting/formatting across the monorepo.
**Output:** Root `biome.json` config, updated scripts, removed ESLint/Prettier dependencies.
**Guidance:** No dependencies. Can run in parallel with other Phase 1 tasks.

- Remove ESLint, Prettier, and related plugins/configs from `apps/admin` dependencies and delete `.eslintrc`/`.prettierrc` config files
- Create root-level `biome.json` with shared formatting and linting rules; update both `apps/admin` and `apps/api` to extend root config
- Update `package.json` scripts across monorepo to use `biome check` and `biome format` instead of eslint/prettier commands

### Task 1.3 – ElysiaJS CMS Worker Setup - Agent_Backend_Foundation
**Objective:** Strip RealWorld API code and configure ElysiaJS with Cloudflare Workers adapter as clean CMS Worker.
**Output:** Clean ElysiaJS Worker entry point with health endpoint and OpenAPI docs.
**Guidance:** **Depends on: Task 1.1 Output by Agent_Infra** (wrangler.toml with bindings). Remove all existing feature modules.

1. Remove all existing RealWorld feature modules (`users/`, `articles/`, `comments/`, `profiles/`, `tags/`), their Drizzle schemas, and migration files from `apps/api/src/`
2. Configure ElysiaJS with `@elysiajs/cloudflare-worker` adapter in `apps/api/src/main.ts`; set up Worker `fetch` handler export
3. Create health check endpoint (`GET /api/health`) and configure OpenAPI documentation base
4. Update `apps/api/tsconfig.json` for Workers runtime types and verify the worker starts with `wrangler dev`

### Task 1.4 – D1 Database & Drizzle Foundation - Agent_Backend_Foundation
**Objective:** Configure Drizzle ORM for D1 (SQLite dialect) with migration infrastructure.
**Output:** Drizzle D1 config, database provider accepting Worker env bindings, empty migration directory.
**Guidance:** **Depends on: Task 1.3 Output** (Worker with D1 binding accessible).

- Replace `drizzle.config.ts` to use D1 SQLite dialect with `drizzle-orm/d1` driver instead of PostgreSQL; update `drizzle-kit` config accordingly
- Remove PostgreSQL dependencies (`postgres`, `pg`) and add `@cloudflare/workers-types` for D1 type bindings
- Create a database provider (`src/database/db.ts`) that accepts the D1 binding from Worker env and returns a typed Drizzle instance
- Set up empty migration directory structure and verify `drizzle-kit generate` works with D1 dialect

### Task 1.5 – better-auth Backend Integration - Agent_Backend_Foundation
**Objective:** Integrate better-auth with email/password provider, session management, and auth middleware on the CMS Worker.
**Output:** Auth module with routes, D1 adapter, user/session tables, and route-protecting middleware.
**Guidance:** **Depends on: Task 1.4 Output** (Drizzle D1 instance for auth tables).

1. Install `better-auth` and configure auth instance in `src/auth/auth.ts` with email/password provider and session settings
2. Set up better-auth D1 database adapter with Drizzle; generate and apply auth-related tables (users, sessions, accounts) via migration
3. Mount better-auth handler on ElysiaJS routes (`/api/auth/*`) for sign-up, sign-in, sign-out, and session endpoints
4. Create auth middleware (`src/auth/auth.middleware.ts`) that validates sessions on protected routes and exposes `user` context to downstream handlers

### Task 1.6 – Shared ArkType Schema Foundation - Agent_Backend_Foundation
**Objective:** Establish shared ArkType schema patterns for API contracts, content types, and field definitions.
**Output:** `src/shared/schemas/` with base types exported for admin consumption.
**Guidance:** **Depends on: Task 1.3 Output** (project structure established). These schemas will be imported by the admin app.

- Create `src/shared/schemas/` directory with base ArkType type definitions: `api-response.ts` (success/error envelope), `pagination.ts` (cursor/offset params), `common.ts` (ID, timestamp, slug patterns)
- Define foundational content type schemas: `collection-definition.ts` (collection shape with fields, metadata), `entry.ts` (generic entry shape), `field-types.ts` (supported field type discriminated union — text, richtext, number, boolean, date, media, relation, json)
- Configure TypeScript path aliases and package exports so `apps/admin` can import shared schemas from `apps/api/src/shared/`

### Task 1.7 – Admin Build Pipeline & Worker Serving - Agent_Frontend_Core
**Objective:** Configure admin SPA to build and be served from the CMS Worker; strip RealWorld-specific pages.
**Output:** Vite build outputting to `apps/admin/dist/`, Worker static file serving, clean admin shell.
**Guidance:** **Depends on: Task 1.3 Output by Agent_Backend_Foundation** (Worker exists to add static serving route).

1. Remove RealWorld-specific feature directories from `apps/admin/src/features/` (tasks, chats, apps) and their routes; retain dashboard, auth, settings, users, and error pages as scaffolding
2. Update Vite build config to output to `apps/admin/dist/` with appropriate base path and asset settings for Worker serving
3. Add static file serving middleware to CMS Worker: serve `apps/admin/dist/` assets for non-API routes, with SPA fallback to `index.html` for client-side routing
4. Verify admin loads correctly via `wrangler dev` — layout, sidebar, routing, and theme switching functional

### Task 1.8 – Admin Auth Client Integration - Agent_Frontend_Core
**Objective:** Replace Clerk with better-auth React client for login, session, and route protection.
**Output:** Auth flows wired to better-auth endpoints, updated auth store, protected route guards.
**Guidance:** **Depends on: Task 1.5 Output by Agent_Backend_Foundation** (backend auth endpoints) and **Task 1.7 Output** (admin shell cleaned up).

1. Remove `@clerk/clerk-react` dependency and all Clerk-specific routes/components from `apps/admin`; clean up Clerk environment variables
2. Install `better-auth/react` client and configure auth client instance pointing to CMS Worker auth endpoints (`/api/auth/*`)
3. Update auth store (`src/stores/auth-store.ts`) to use better-auth session; wire sign-in, sign-up, and sign-out forms to better-auth client methods
4. Update route guards in `_authenticated` layout to check better-auth session state; redirect unauthenticated users to sign-in

## Phase 2: Collections & Entries

### Task 2.1 – Collections & Entries D1 Schema - Agent_Backend_Foundation
**Objective:** Create core D1 database tables for content modeling: collections, entries, and entry_versions.
**Output:** Drizzle schema files and generated D1 migration.
**Guidance:** **Depends on: Task 1.4 Output** (Drizzle D1 foundation). These schemas are the foundation for all subsequent content features.

- Create `src/collections/collections.schema.ts` with Drizzle D1 table: `collections` (id, name, slug, singleton flag, fields as JSON, default_locale, supported_locales, timestamps) and `fields` metadata shape
- Create `src/entries/entries.schema.ts` with Drizzle D1 tables: `entries` (id, collection_id FK, slug, status enum, data as JSON with localized fields, version, timestamps) and `entry_versions` (id, entry_id FK, version, data snapshot, created_by, created_at)
- Define ArkType validation schemas in `src/shared/schemas/` matching the Drizzle table shapes for API input/output validation
- Generate and verify D1 migration via `drizzle-kit generate`

### Task 2.2 – Collections & Entries CRUD API - Agent_Backend_Foundation
**Objective:** Implement REST API endpoints for collections and entries using vertical feature slice architecture.
**Output:** Complete collections and entries feature slices (controller → service → repository) with validated endpoints.
**Guidance:** **Depends on: Task 2.1 Output** (D1 tables). Follow vertical slice: controller → service → repository per feature.

1. Create collections feature slice (`src/collections/`): `collections.repository.ts` (D1 queries), `collections.service.ts` (business logic, slug generation), `collections.controller.ts` (ElysiaJS routes: GET list, GET by ID/slug, POST create, PUT update, DELETE)
2. Create entries feature slice (`src/entries/`): `entries.repository.ts` (D1 queries with collection-aware filtering), `entries.service.ts` (CRUD logic, version creation on updates), `entries.controller.ts` (ElysiaJS routes: GET list with pagination/filtering, GET by ID, POST create, PUT update, DELETE)
3. Apply ArkType request/response validation on all endpoints using shared schemas from Task 1.6; include proper error responses
4. Register both controllers in the main app module under `/api/admin/collections` and `/api/admin/entries` route groups

### Task 2.3 – Collection Manager Admin UI - Agent_Frontend_Core
**Objective:** Build admin interface for managing collections (content types) with dynamic field editor.
**Output:** Collection list page, create/edit form with field editor, delete confirmation.
**Guidance:** **Depends on: Task 2.2 Output by Agent_Backend_Foundation** (API endpoints). Use existing data-table and shadcn/ui components.

1. Create `src/features/collections/` directory with TanStack Router route files under `_authenticated/collections/` (index, create, edit by ID)
2. Build collection list page using existing data-table components: columns for name, slug, singleton flag, field count, actions (edit, delete); TanStack Query hooks for fetching collections
3. Build collection create/edit form with React Hook Form + ArkType validation: name, slug (auto-generated), singleton toggle, default locale, supported locales multi-select
4. Build dynamic field editor component: add/remove/reorder fields, each field has name, type (select from supported types), required toggle, localizable toggle; field type selection shows type-specific options

### Task 2.4 – Entry Editor Admin UI - Agent_Frontend_Core
**Objective:** Build admin interface for managing entries with dynamic form rendering based on collection schema.
**Output:** Entry list page (scoped to collection), dynamic entry form, field renderer registry.
**Guidance:** **Depends on: Task 2.2 Output by Agent_Backend_Foundation** (API endpoints) and **Task 2.3 Output** (collection context).

1. Create `src/features/entries/` directory with TanStack Router route files under `_authenticated/collections/$collectionId/entries/` (index, create, edit by ID)
2. Build entry list page scoped to collection: data table with columns dynamically generated from collection field definitions, pagination, status badge, actions (edit, delete)
3. Build field renderer registry: map each field type (text, richtext, number, boolean, date, media, json) to a shadcn/ui form component; richtext uses a textarea placeholder (full editor deferred)
4. Build entry create/edit form: fetch collection schema, dynamically render field components from registry, React Hook Form with ArkType validation, version display on edit, save with optimistic version check

## Phase 3: Relationships

### Task 3.1 – Relations D1 Schema & Service - Agent_Backend_Features
**Objective:** Create relations table and service layer for managing entry relationships with populate resolver.
**Output:** Relations Drizzle schema, relation service, populate resolver with depth limiting, migration.
**Guidance:** **Depends on: Task 2.1 Output by Agent_Backend_Foundation** (entries table for foreign keys). Supports one-to-one, one-to-many, many-to-many.

- Create `src/relations/relations.schema.ts` with Drizzle D1 table: `relations` (id, source_entry_id, target_entry_id, source_collection_id, target_collection_id, relation_type enum [one-to-one, one-to-many, many-to-many], field_name, sort_order, timestamps)
- Create `src/relations/relations.service.ts` with link, unlink, and query operations; enforce relation type constraints (e.g., one-to-one uniqueness)
- Implement populate resolver in `src/relations/relations.resolver.ts` that recursively resolves related entries with configurable depth limit (default 1, max 3)
- Generate D1 migration and add ArkType schemas for relation input/output validation

### Task 3.2 – Relations API Endpoints - Agent_Backend_Features
**Objective:** Expose relation operations as API endpoints and integrate populate into entry queries.
**Output:** Relations controller with link/unlink/query endpoints; entry endpoints enhanced with populate support.
**Guidance:** **Depends on: Task 3.1 Output** (relations table and service).

- Create `src/relations/relations.controller.ts` with endpoints: POST `/api/admin/relations/link`, POST `/api/admin/relations/unlink`, GET `/api/admin/relations/:entryId` (list relations for entry)
- Extend entries controller GET endpoints to accept `?populate=fieldName&depth=N` query params, using the populate resolver to inline related entries in responses
- Apply ArkType validation on all relation endpoints; enforce that source/target collections have matching relation field definitions

### Task 3.3 – Relationship Admin UI Components - Agent_Frontend_Advanced
**Objective:** Build relation picker and display components; integrate into entry form field renderer.
**Output:** Relation picker (search/select), related entries display, field renderer integration.
**Guidance:** **Depends on: Task 3.2 Output by Agent_Backend_Features** (API endpoints) and **Task 2.4 Output by Agent_Frontend_Core** (field renderer registry).

1. Build relation picker component (`src/features/entries/components/relation-picker.tsx`): searchable combobox that queries entries from the target collection, supports single select (one-to-one) and multi-select (one-to-many, many-to-many) modes
2. Build related entries display component: show linked entries as cards/chips with name and collection, support reordering (for ordered relations) and unlinking
3. Register the relation field type in the field renderer registry from Task 2.4; wire link/unlink actions to the relations API endpoints via TanStack Query mutations

## Phase 4: Per-field Localization

### Task 4.1 – Localization Backend Service - Agent_Backend_Features
**Objective:** Implement locale-aware field storage, retrieval, and filtering in entries and collections services.
**Output:** Locale management on collections, localized field read/write, locale-filtered API responses.
**Guidance:** **Depends on: Task 2.1 and Task 2.2 Output by Agent_Backend_Foundation** (collections/entries schema and API). Localized fields stored as `{ locale: value }` JSON.

1. Enhance collections service to manage locale configuration: validate `default_locale` and `supported_locales` on collection create/update; add migration if schema changes needed
2. Update entries service to handle localized field storage: on create/update, validate that localized fields contain only supported locale keys; store as `{ locale: value }` JSON structure for fields marked `localizable: true`
3. Add `?locale=xx` query parameter to entries GET endpoints: when specified, flatten localized fields to single-locale values in response; when omitted, return full locale map
4. Add ArkType schemas for locale-aware entry input (accepts `{ en: "...", fr: "..." }` shape) and locale-filtered output (flat single-locale response)

### Task 4.2 – Localization Admin UI - Agent_Frontend_Advanced
**Objective:** Build locale switching, per-field locale editing, and locale configuration in the admin.
**Output:** Locale switcher component, locale-aware entry form, locale management in collection settings.
**Guidance:** **Depends on: Task 4.1 Output by Agent_Backend_Features** (locale-aware API) and **Task 2.4 Output by Agent_Frontend_Core** (entry form).

1. Build locale switcher component (`src/features/entries/components/locale-switcher.tsx`): dropdown/tabs showing collection's supported locales, active locale state, visual indicator for fields missing translations in current locale
2. Update entry form rendering: for localizable fields, show content for the active locale; add locale badge on localizable field labels; on save, merge edited locale data into the full locale map without overwriting other locales
3. Add locale management to collection settings: UI for configuring supported locales and default locale in the collection create/edit form from Task 2.3

## Phase 5: Command Engine

### Task 5.1 – Command Type Definitions & ArkType Schemas - Agent_Backend_Features
**Objective:** Define all command types and envelope structure as ArkType schemas shared across backend and admin.
**Output:** ArkType schemas for all Phase 1 command types, envelope wrapper, shared exports.
**Guidance:** **Depends on: Task 2.1 Output by Agent_Backend_Foundation** and **Task 3.1 Output** (entry/relation shapes inform command payloads). Central to the CMS's mutation model.

- Define ArkType schemas for all Phase 1 command types in `src/commands/schemas/`: `createEntry`, `updateEntry`, `deleteEntry`, `bulkUpdate`, `updateSingleton`, `linkRelation`, `unlinkRelation`, `publishNow`, `unpublishNow` — each with typed payload matching the target operation
- Define command envelope schema in `src/commands/schemas/envelope.ts`: wraps any command with `actor` (userId, source: "admin"|"ai"|"sync"), `optimisticVersion` (for conflict detection), `transactionId` (for grouping), `dryRun` (boolean), `timestamp`
- Define `transaction` command schema that groups multiple commands with atomic execution semantics
- Export all command schemas from `src/shared/schemas/commands.ts` for admin consumption

### Task 5.2 – Command Execution Engine - Agent_Backend_Features
**Objective:** Build the deterministic command processor with handler routing, transaction support, and audit logging.
**Output:** Command engine, type-specific handlers, processed_commands and audit_log tables.
**Guidance:** **Depends on: Task 5.1 Output** (command schemas) and **Task 2.2 Output by Agent_Backend_Foundation** (entries service). High-complexity task — handlers call existing services.

1. Create `src/commands/commands.schema.ts` with Drizzle D1 table: `processed_commands` (id, command_type, payload JSON, actor JSON, result JSON, status enum [success, failed, dry_run], executed_at) and `audit_log` (id, command_id FK, entity_type, entity_id, action, changes JSON, timestamp)
2. Build command engine core (`src/commands/engine.ts`): accepts validated command envelopes, routes to type-specific handlers, wraps execution in D1 transaction, records to processed_commands and audit_log
3. Implement command handlers (`src/commands/handlers/`): one handler per command type that performs the actual DB mutations via existing services (entries, relations); each handler validates optimistic version and returns result
4. Implement transaction command handler: accepts array of commands, executes all within a single D1 transaction, rolls back on any failure
5. Generate D1 migration for processed_commands and audit_log tables

### Task 5.3 – Command Dry-Run & Diff Service - Agent_Backend_Features
**Objective:** Implement dry-run mode that generates field-level diffs without executing mutations.
**Output:** Diff service, dry-run engine pathway, diff response schema.
**Guidance:** **Depends on: Task 5.2 Output** (command engine).

- Create `src/commands/diff.service.ts`: for each command type, compute the diff between current state and would-be state (field-level changes, relation additions/removals); return structured diff object
- Integrate dry-run pathway into command engine: when envelope has `dryRun: true`, run validation and diff generation but skip actual DB mutations; record in processed_commands with `dry_run` status
- Define ArkType schema for diff response: `{ field: string, before: any, after: any, action: "add"|"update"|"remove" }[]` — export for admin consumption

### Task 5.4 – Command API Endpoint - Agent_Backend_Features
**Objective:** Expose the command engine as a single POST endpoint for all mutations.
**Output:** Commands controller with validation, error handling, and structured responses.
**Guidance:** **Depends on: Task 5.2 Output** (engine) and **Task 5.3 Output** (diff service). Admin routes all mutations through this endpoint.

- Create `src/commands/commands.controller.ts` with `POST /api/admin/commands` endpoint: accepts command envelope, validates with ArkType, passes to command engine, returns result or diff
- Implement proper error handling: validation errors (400), optimistic version conflicts (409), authorization errors (403), engine failures (500); all errors include structured response
- Mark direct CRUD endpoints from Phase 2 as internal-only (used by command handlers); admin should route all mutations through the commands endpoint

### Task 5.5 – Admin Command Integration - Agent_Frontend_Core
**Objective:** Refactor admin mutations to use command endpoint; add diff preview capability.
**Output:** Command builder utilities, updated mutation hooks, diff preview component.
**Guidance:** **Depends on: Task 5.4 Output by Agent_Backend_Features** (command API endpoint). All admin mutations must go through commands.

1. Create command builder utilities (`src/features/commands/command-builder.ts`): helper functions that construct typed command envelopes from form data (e.g., `buildCreateEntryCommand(collectionId, data, actor)`)
2. Update all admin mutation hooks (entry create/update/delete, relation link/unlink) to use `POST /api/admin/commands` with constructed command envelopes instead of direct CRUD endpoints
3. Build diff preview component (`src/features/commands/components/diff-preview.tsx`): displays field-level changes before save using dry-run response; shows before/after values with visual highlighting
4. Add "Preview Changes" button to entry edit form that triggers dry-run and shows diff preview dialog before final submission

## Phase 6: Caching & Snapshots

### Task 6.1 – Snapshot Generation Service - Agent_Backend_Platform
**Objective:** Build snapshot generator that creates pre-computed JSON snapshots of published content with resolved relations and localized fields.
**Output:** Snapshot service, per-collection per-locale snapshots, cache tag tracking table.
**Guidance:** **Depends on: Task 3.1 Output by Agent_Backend_Features** (populate resolver) and **Task 4.1 Output by Agent_Backend_Features** (locale-aware entries). Snapshots are the primary cache unit.

- Create `src/cache/snapshot.service.ts`: builds JSON snapshots per collection per locale; queries published entries, resolves relations (using populate resolver from Task 3.1), flattens localized fields to target locale
- Implement list and single-entry snapshot generation: list snapshots include paginated entry arrays; single-entry snapshots include full resolved content
- Create `src/cache/cache-tags.schema.ts` with Drizzle D1 table: `cache_tags` (id, tag, snapshot_key, created_at) for tracking which snapshots are affected by which entities
- Generate cache tags during snapshot build (e.g., `collection:articles`, `entry:abc123`, `locale:en`) to enable selective invalidation

### Task 6.2 – KV Storage & Cache Invalidation - Agent_Backend_Platform
**Objective:** Store snapshots in KV with versioned keys; implement tag-based invalidation triggered by command execution.
**Output:** KV service, versioned key scheme, invalidation service wired to command engine.
**Guidance:** **Depends on: Task 6.1 Output** (snapshot service/cache tags) and **Task 5.2 Output by Agent_Backend_Features** (command engine for hooks). Invalidation is the critical correctness path.

1. Create `src/cache/kv.service.ts`: abstracts KV read/write operations; stores serialized snapshots with versioned keys (e.g., `snapshot:v{version}:articles:en:list`)
2. Implement versioned key scheme: version counter increments on invalidation; stale keys are cleaned up lazily or via periodic cleanup
3. Create `src/cache/invalidation.service.ts`: given a set of cache tags (from command execution), identify affected snapshot keys and invalidate them by incrementing version; supports stale-while-revalidate by keeping old snapshots readable during rebuild
4. Wire invalidation service into command engine: after successful command execution (non-dry-run), extract affected entity IDs, compute cache tags, trigger selective invalidation and snapshot regeneration

### Task 6.3 – Public API with CDN Caching - Agent_Backend_Platform
**Objective:** Create public read API serving cached snapshots with CDN cache headers and multi-tier fallback.
**Output:** Public collection/entry endpoints, CDN cache-control headers, KV→D1 fallback.
**Guidance:** **Depends on: Task 6.1 Output** (snapshot service) and **Task 6.2 Output** (KV layer). Target >90% CDN cache hit ratio.

- Create `src/public/public.controller.ts` with read-only endpoints: `GET /api/public/:collection` (list), `GET /api/public/:collection/:id` (single entry), `GET /api/public/:singleton` (singleton); support `?locale=xx` and `?populate=field` query params
- Implement multi-tier cache read flow: check KV snapshot first → on miss, generate snapshot from D1, store in KV, return response
- Set CDN cache-control headers: `Cache-Control: public, max-age=60, stale-while-revalidate=300`; add `CDN-Cache-Control` for Cloudflare-specific directives; set `Cache-Tag` headers for tag-based purging
- Serve only published entries in public API; filter out draft/scheduled/archived content at the query level

## Phase 7: Offline Sync

### Task 7.1 – Sync Backend Endpoints & Change Log - Agent_Backend_Platform
**Objective:** Create change log table and sync endpoints for the offline-first cursor-based protocol.
**Output:** change_log table, pull/push sync endpoints, server-side conflict detection.
**Guidance:** **Depends on: Task 5.2 Output by Agent_Backend_Features** (command engine for change log recording). Sync protocol is cursor-based with per-command conflict status.

1. Create `src/sync/sync.schema.ts` with Drizzle D1 table: `change_log` (id, sequence auto-increment, entity_type, entity_id, command_id FK, change_type enum, payload JSON, timestamp); index on sequence for cursor queries
2. Wire change log recording into command engine: after each successful command execution, append change log entry with the affected entity and change details
3. Create `src/sync/sync.controller.ts` with `GET /api/admin/sync/pull?cursor=N&limit=100`: returns change log entries after cursor, includes new cursor value for next pull; `POST /api/admin/sync/push`: accepts batch of command envelopes from offline queue
4. Implement server-side conflict detection on push: for each pushed command, compare optimistic version with current version; return per-command success/conflict status with current server state for conflicting entries

### Task 7.2 – Dexie Local Store Setup - Agent_Frontend_Advanced
**Objective:** Set up Dexie IndexedDB database in the admin for offline data, command queue, and sync state.
**Output:** Dexie database with tables mirroring server state, command queue, sync state tracking.
**Guidance:** **Depends on: Task 2.1 Output by Agent_Backend_Foundation** (entry/collection shapes for local schema). Install Dexie and define offline-first data model.

- Install Dexie and create `src/features/sync/local-db.ts`: define Dexie database with tables mirroring server: `collections` (cached collection definitions), `entries` (cached entries with full locale data), `relations` (cached relations)
- Add `command_queue` table: stores command envelopes created offline with status (pending, syncing, synced, conflicted), created_at, synced_at
- Add `sync_state` table: stores last sync cursor, last sync timestamp, sync status (idle, syncing, error), per-collection sync metadata
- Implement Dexie version migrations for schema evolution; initialize database on admin app startup

### Task 7.3 – Sync Engine Client - Agent_Frontend_Advanced
**Objective:** Build bidirectional sync engine managing push/pull between Dexie and server with retry logic.
**Output:** Sync engine with push/pull, automatic scheduling, exponential backoff, TanStack Query integration.
**Guidance:** **Depends on: Task 7.1 Output by Agent_Backend_Platform** (sync endpoints) and **Task 7.2 Output** (Dexie store). Core offline-first infrastructure.

1. Create `src/features/sync/sync-engine.ts` push logic: drain command_queue entries with status "pending", batch POST to `/api/admin/sync/push`, update queue status based on per-command response (synced or conflicted)
2. Implement pull logic: call `GET /api/admin/sync/pull` with stored cursor, apply incoming changes to Dexie tables (upsert entries, update relations), advance cursor in sync_state
3. Implement sync scheduler: automatic sync on reconnect (online event), periodic background sync (configurable interval), manual trigger; exponential backoff on failures; sync status exposed via Zustand store
4. Integrate with admin app: wrap TanStack Query with Dexie-first reads (read from local store, background sync), queue mutations to command_queue when offline, flush on reconnect

### Task 7.4 – Conflict Resolution UI - Agent_Frontend_Advanced
**Objective:** Build UI for viewing and resolving sync conflicts with per-field merge controls.
**Output:** Conflict list page, side-by-side resolution view, sync status indicator.
**Guidance:** **Depends on: Task 7.3 Output** (sync engine exposes conflict state). Per-locale conflict resolution for localized fields.

1. Build conflict list page (`src/features/sync/pages/conflicts.tsx`): shows command_queue entries with "conflicted" status; displays entry name, collection, conflict timestamp, field summary
2. Build conflict resolution view: side-by-side diff of local version vs server version, per-field "keep local" / "keep server" / "merge" controls; for localized fields, resolve per-locale independently; on resolve, create new command with merged data and re-queue
3. Add sync status indicator to admin header: shows sync state (synced, syncing, offline, conflicts), conflict count badge; clicking navigates to conflict list

## Phase 8: Scheduled Publishing

### Task 8.1 – Lifecycle State Machine - Agent_Backend_Platform
**Objective:** Implement entry lifecycle state machine with valid transitions and schedule-related command handlers.
**Output:** Lifecycle service, schedule fields on entries, publishNow/schedulePublish/unpublishNow handlers.
**Guidance:** **Depends on: Task 5.2 Output by Agent_Backend_Features** (command engine) and **Task 6.2 Output** (cache invalidation). Publishing triggers snapshot regeneration.

- Create `src/scheduling/lifecycle.service.ts`: define valid state transitions (draft→scheduled, draft→published, scheduled→published, published→archived, scheduled→draft, published→draft); reject invalid transitions with descriptive errors
- Add `scheduled_publish_at` and `scheduled_unpublish_at` nullable timestamp fields to entries table via migration; status enum already includes draft/scheduled/published/archived
- Implement command handlers for `schedulePublish` (sets schedule timestamps, transitions to "scheduled"), `publishNow` (transitions to "published", triggers cache invalidation), `unpublishNow` (transitions to "draft" or "archived")
- Wire lifecycle transitions into cache invalidation: publishing/unpublishing triggers snapshot regeneration for affected collection/locale combinations

### Task 8.2 – Scheduler Worker - Agent_Backend_Platform
**Objective:** Create separate Cloudflare Worker with Cron Triggers to process due scheduled entries.
**Output:** Scheduler Worker entry point, cron handler, due entry processing logic.
**Guidance:** **Depends on: Task 8.1 Output** (lifecycle service/handlers) and **Task 1.1 Output** (wrangler.scheduler.toml). Deploys independently from CMS Worker.

1. Create `apps/api/src/scheduler/worker.ts`: separate Worker entry point with `scheduled` event handler for Cron Triggers; bind D1 and KV from `wrangler.scheduler.toml`
2. Implement cron handler: query entries table for entries with `status = "scheduled"` and `scheduled_publish_at <= now()`; also query for `status = "published"` with `scheduled_unpublish_at <= now()`
3. For each due entry, execute the appropriate command (publishNow or unpublishNow) through the command engine; log results and handle failures (retry on next cron tick)
4. Configure `wrangler.scheduler.toml` with cron trigger schedule (e.g., `*/1 * * * *` for every minute); ensure separate deployment from CMS Worker

### Task 8.3 – Publishing Workflow Admin UI - Agent_Frontend_Advanced
**Objective:** Build admin UI for scheduling and managing entry publication lifecycle.
**Output:** Status badges, schedule picker, publish actions, publishing overview page.
**Guidance:** **Depends on: Task 8.1 Output by Agent_Backend_Platform** (lifecycle API) and **Task 5.5 Output by Agent_Frontend_Core** (command builder utilities).

1. Add entry status badge component to entry list and entry editor: color-coded status (draft=gray, scheduled=blue, published=green, archived=yellow); show scheduled dates when applicable
2. Build schedule picker component: date/time pickers for `scheduled_publish_at` and `scheduled_unpublish_at`; integrate into entry editor sidebar panel
3. Add publish action buttons to entry editor: "Publish Now", "Schedule", "Unpublish" with confirmation dialogs; wire to command engine via command builder utilities from Task 5.5
4. Build publishing overview page (`src/features/scheduling/pages/overview.tsx`): calendar or timeline view of upcoming scheduled publications; filterable by collection; shows countdown to next scheduled action

