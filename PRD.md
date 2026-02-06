# 📘 PRODUCT REQUIREMENTS DOCUMENT

# **EdgeCMS — AI-Native Offline-First Cloudflare Headless CMS**

**Version:** 2.1
**Target Platform:** Cloudflare Workers Ecosystem
**Architecture Style:** Edge-native, AI-native, offline-first modular CMS
**Primary Goal:** Deterministic, ultra-low-latency, globally distributed CMS with AI command editing, offline admin workflows, and cost-optimized edge architecture

---

# 1. Executive Summary

EdgeCMS is a next-generation headless CMS built exclusively for the Cloudflare edge stack. It combines:

* Offline-first admin editing
* AI-native command-driven content operations
* Per-field localization
* Relationship-aware collections
* Singleton content types
* Scheduled publishing workflows
* Snapshot-based ultra-low-latency caching
* Plugin extensibility
* ArkType-driven schema consistency

EdgeCMS acts as a deterministic content operating system where humans and AI collaborate through structured commands validated by shared ArkType schemas.

---

# 2. Product Goals

## 2.1 Primary Goals

* Sub-50ms cached global API latency
* > 90% CDN cache hit ratio
* Fully offline admin editing
* AI tool-driven command execution
* Per-field localization
* Relationship modeling
* Singleton collections
* Scheduled publish/unpublish
* Plugin extensibility
* Predictable Cloudflare cost scaling
* Unified ArkType schema across UI, API, and AI

## 2.2 Non-Goals

* Traditional monolithic CMS hosting
* Deep recursive graph traversal
* External image processing services (all processing runs in-browser or in-Worker via WASM)
* Real-time collaborative editing (v1)

---

# 3. System Architecture Overview

## 3.1 Logical Architecture

```
Client → CDN Cache → CMS Worker → Multi-Tier Cache → D1 + R2
Admin App ↔ Local DB ↔ Sync Engine ↔ CMS Worker
Admin App → WASM Codecs (jSquash) → Resize + WebP encode → Upload pre-optimized variants
CMS Worker → WASM Codecs (jSquash) → Server-side fallback for API/programmatic uploads
CMS Worker → AI SDK → Cloudflare AI Gateway → Qwen / Gemini
Durable Object (Publish Scheduler) ↔ CMS Worker
```

## 3.2 Infrastructure Components

* CMS Worker (ElysiaJS — includes AI Gateway, Image Pipeline fallback, and Publish Scheduler DO)
* D1 relational database
* KV snapshot cache
* R2 asset storage (original uploads + optimized WebP/AVIF variants)
* CDN edge cache
* Cloudflare AI Gateway (caching, logging, rate limiting for LLM calls)
* WASM image codecs (jSquash — client-side primary, Worker-side fallback)

---

# 4. Technology Stack

## Backend

* Cloudflare Workers
* ElysiaJS
* Drizzle ORM
* D1 database
* KV + CDN caching
* R2 storage
* Microsoft Entra ID auth
* ArkType schema system
* Vercel AI SDK (provider-agnostic LLM integration)
* Qwen (primary AI provider via OpenAI-compatible API)
* Google Gemini (fallback / dev-tier AI provider)
* jSquash WASM codecs — server-side fallback (image optimization — derived from Google Squoosh)

## Admin

* React + Vite
* ShadCN UI
* TanStack Query
* IndexedDB / SQLite WASM
* ArkType shared schemas
* jSquash WASM codecs — client-side primary (browser-based image optimization before upload)

---

# 5. Content Modeling System

## 5.1 Collections

Collections define:

* structured fields
* relationships
* localization rules
* singleton flag
* lifecycle behavior

## 5.2 Singleton Collections

Singletons contain exactly one entry.

Examples:

* site settings
* homepage
* navigation

---

# 6. Per-Field Localization

Fields may be localized independently.

Collections define:

* default locale
* supported locales

Localized data stored as:

```
field: { en: "...", fr: "..." }
```

Snapshots are generated per locale.

---

# 7. Relationships Between Collections

Supported:

* one-to-one
* one-to-many
* many-to-many

Stored in normalized relations tables and resolved during snapshot generation.

Populate depth is limited.

---

# 8. Scheduled Publishing System

## 8.1 Entry Lifecycle States

* draft — not visible to public API
* scheduled — has a `publishAt` timestamp; invisible until that time
* published — visible to public API
* archived — not visible to public API

Entries have optional `publishAt` and `unpublishAt` timestamps (ISO 8601).

## 8.2 Request-Time Evaluation (Primary Mechanism)

The public API evaluates publish/unpublish timestamps at query time rather than relying on background status transitions:

* Snapshot queries include `scheduled` entries whose `publishAt <= now()` and whose `unpublishAt` is null or `> now()`
* This guarantees correctness regardless of cache state — the source of truth is always the timestamp, not the status enum
* No cron worker or background polling required

## 8.3 Dynamic Cache-Control TTLs

Static cache headers would serve stale content across publish boundaries. Instead, TTLs are computed dynamically:

* Query the nearest future `publishAt` or `unpublishAt` for the collection
* Set `max-age` and `CDN-Cache-Control` to `min(default_ttl, seconds_until_next_transition)`
* As a transition approaches, TTLs shrink toward zero — CDN cache expires at the right moment
* After the transition passes with no upcoming ones, TTLs return to normal long values
* KV snapshot TTLs follow the same logic, capped between 60s and 3600s

## 8.4 Proactive Invalidation via Durable Object Alarms

Request-time evaluation handles active traffic correctly, but if a collection has zero traffic around publish time, KV snapshots remain stale until the next request. A Durable Object with `alarm()` provides proactive invalidation:

* When a `schedulePublish` or `scheduleUnpublish` command is processed, the Publish Scheduler DO is notified with the entry ID, collection slug, and transition timestamp
* The DO sets an alarm for the exact transition time
* When the alarm fires, it bumps the KV version for the affected collection+locale, ensuring the next request generates a fresh snapshot
* The DO maintains a sorted queue of pending transitions and chains alarms for the nearest one
* No cron triggers required — alarms are precise and event-driven

## 8.5 Unpublish Behavior

Unpublishing mirrors publishing:

* `unpublishAt` timestamp causes the entry to stop appearing in public API responses after that time
* Dynamic TTLs shrink as `unpublishAt` approaches, same as for `publishAt`
* DO alarm fires at `unpublishAt` to proactively invalidate KV

Public API serves only content that is currently within its publish window.

---

# 9. Database Design

Core tables:

* users / roles / permissions
* collections / fields
* entries / entry_versions
* relations
* assets (upload metadata, dimensions, blurhash — see §14.6)
* asset_variants (per-variant format, R2 key, dimensions, file size — see §14.6)
* processed_commands
* audit_log
* change_log
* schema_snapshots
* cache_tags

Entries store JSON with localized fields. Entries have optional `publish_at` and `unpublish_at` timestamp columns for scheduled publishing (see §8).

---

# 10. Command-Based Editing System

## 10.1 Command Model

All mutations are typed commands validated by ArkType.

Command types:

* createEntry
* updateEntry
* deleteEntry
* bulkUpdate
* updateSingleton
* linkRelation / unlinkRelation
* schedulePublish / scheduleUnpublish
* publishNow / unpublishNow
* transaction

## 10.2 Command Envelope

Commands are wrapped in envelopes containing:

* actor metadata
* optimistic version checks
* transaction grouping
* dry-run mode

## 10.3 Validation

ArkType schemas enforce:

* command structure
* field types
* lifecycle rules
* localization constraints

## 10.4 Execution

Commands execute deterministically through a unified engine.

## 10.5 Preview & Diff

Dry-run mode generates diffs before execution.

---

# 11. Offline-First Admin Architecture

## 11.1 Local Store

Admin stores:

* schema snapshots
* entries
* relations
* command queue
* sync state

## 11.2 Operation Queue

All edits become command envelopes stored locally.

## 11.3 Sync Protocol

Client pushes commands and pulls change logs using cursor-based sync.

## 11.4 Conflict Resolution

Field-level merge with version checks.

Localized fields merge independently.

---

# 12. AI Tool-Driven Editing Engine

## 12.1 AI Principles

AI generates structured commands via shared ArkType schemas. AI never mutates the database directly — it produces command envelopes that are validated and executed by the command engine.

## 12.2 AI Capabilities

* single object updates
* bulk collection updates
* cross-collection transactions
* localization generation
* relationship navigation
* scheduling assistance

## 12.3 Provider Strategy

EdgeCMS uses Vercel AI SDK for provider-agnostic LLM integration, allowing model swaps via environment config without code changes. Both providers expose OpenAI-compatible APIs and support tool-calling.

**Primary: Qwen (Alibaba Cloud DashScope)**

* Qwen-Turbo — simple CRUD commands ($0.05/$0.20 per 1M tokens)
* Qwen3 235B A22B — bulk operations, localization generation ($0.20/$0.60 per 1M tokens)
* Qwen3 Max — complex transactions requiring deep reasoning ($1.20/$6.00 per 1M tokens)

**Fallback: Google Gemini**

* Gemini 2.0 Flash — simple commands, free tier for dev/staging ($0.10/$0.40 per 1M tokens)
* Gemini 2.5 Flash — mid-tier operations ($0.30/$2.50 per 1M tokens)

## 12.4 Model Router

Commands are routed to cost-appropriate models based on command type complexity:

* **Nano tier** (Qwen-Turbo / Gemini 2.0 Flash): `createEntry`, `updateEntry`, `deleteEntry`, `publishNow`, `unpublishNow`
* **Mid tier** (Qwen3 235B A22B / Gemini 2.5 Flash): `bulkUpdate`, `linkRelation`, `unlinkRelation`, `schedulePublish`, localization generation
* **Heavy tier** (Qwen3 Max): `transaction`, cross-collection operations, complex reasoning

## 12.5 Cost Optimization

* **Prompt caching**: Collection schemas and tool definitions are repeated on every call. AI SDK leverages provider-level prompt caching (Qwen and Gemini both support cached prefixes) to reduce input token costs.
* **Cloudflare AI Gateway**: All provider calls are routed through Cloudflare AI Gateway for response-level caching, rate limiting, logging, and observability. Identical prompts (e.g., repeated translation requests) hit the gateway cache instead of the provider.
* **Estimated cost**: ~$16/month for 10,000 AI commands using the Qwen-primary tiered routing strategy.

## 12.6 AI Gateway Architecture

The AI Gateway runs within the CMS Worker (not a separate Worker). It builds context packs from collection schemas and entry data, then dispatches tool-calling requests through AI SDK:

```
Admin UI → CMS Worker → AI SDK → Cloudflare AI Gateway → Qwen / Gemini
                         ↓
                  Command Envelope
                         ↓
                  Command Engine → D1
```

---

# 13. API Design

## Public API

```
GET /api/public/:collection
GET /api/public/:collection/:id
GET /api/public/assets/:id/:variant.:format   (e.g. /assets/abc/medium.webp)
```

Singleton:

```
GET /api/public/:singleton
```

The asset endpoint serves format-negotiated image variants. When accessed without an explicit format, it checks the `Accept` header and serves AVIF > WebP > original.

## Admin API

```
POST /api/admin/commands
POST /api/admin/assets/upload                  (multipart — triggers WASM pipeline)
GET  /api/admin/assets                         (list with metadata)
GET  /api/admin/assets/:id                     (metadata + variant URLs)
DELETE /api/admin/assets/:id                   (soft delete — R2 cleanup deferred)
GET  /api/admin/sync/pull
```

Additional CRUD endpoints supported.

All validated via ArkType.

---

# 14. Image Processing Pipeline

## 14.1 Overview

EdgeCMS processes uploaded images entirely within the Cloudflare Worker using WASM-compiled codecs from [jSquash](https://github.com/jamsinclair/jSquash) (derived from [Google Squoosh](https://github.com/GoogleChromeLabs/squoosh)). All images are decoded, resized, optimized, and converted to WebP format at the edge — no external image processing services required.

## 14.2 WASM Codec Stack

jSquash provides browser/Worker-compatible WASM modules that run natively in Cloudflare Workers:

* **@jsquash/png** — decode PNG inputs (Rust PNG crate)
* **@jsquash/jpeg** — decode JPEG inputs (MozJPEG)
* **@jsquash/webp** — encode optimized WebP output (libwebp)
* **@jsquash/avif** — encode AVIF output for modern browsers (libavif)
* **@jsquash/resize** — resize images to target dimensions (Lanczos3 resampling)

These modules use no dynamic code execution (`eval`, `new Function`), making them compatible with Cloudflare Workers' V8 isolate restrictions.

## 14.3 Processing Pipeline

```
Upload (any supported format)
  → Decode (JPEG/PNG/WebP/AVIF → raw ImageData)
  → Resize (generate size variants via @jsquash/resize)
  → Encode to WebP (primary output format, quality 80)
  → Encode to AVIF (optional, for supporting browsers)
  → Store variants in R2 (immutable, content-addressed keys)
  → Sync asset metadata to D1
```

## 14.4 Size Variants

Each upload produces four immutable R2 variants, all encoded as WebP:

| Variant   | Max Dimension | Use Case                    |
|-----------|---------------|-----------------------------|
| thumbnail | 150px         | Admin grid views, previews  |
| small     | 480px         | Mobile images, cards        |
| medium    | 1024px        | Standard content images     |
| large     | 2048px        | Hero images, full-width     |

The original file is also stored in R2 unmodified for lossless archival.

## 14.5 Format Strategy

* **WebP** is the primary output format — ~30% smaller than JPEG at equivalent quality, supported by all modern browsers
* **AVIF** is generated as an optional secondary format for browsers that support it — ~50% smaller than JPEG
* The public API serves format-appropriate variants via `Accept` header negotiation (AVIF > WebP > original)
* Quality defaults: WebP 80, AVIF 50 (perceptually equivalent)

## 14.6 Asset Metadata in D1

The `assets` table stores metadata for each uploaded file:

* `id` — unique asset identifier
* `filename` — original filename
* `mime_type` — original MIME type
* `file_size` — original file size in bytes
* `width` / `height` — original dimensions
* `blurhash` — compact placeholder hash for progressive loading
* `variants` — JSON map of variant keys → R2 paths and dimensions
* `created_at` / `updated_at` — timestamps
* `created_by` — actor reference

The `asset_variants` table stores per-variant details:

* `asset_id` — FK to assets
* `variant` — variant name (thumbnail, small, medium, large, original)
* `format` — output format (webp, avif, original)
* `r2_key` — R2 object key
* `width` / `height` — variant dimensions
* `file_size` — variant file size in bytes

## 14.7 R2 Storage Layout

```
assets/{asset_id}/original.{ext}
assets/{asset_id}/thumbnail.webp
assets/{asset_id}/small.webp
assets/{asset_id}/medium.webp
assets/{asset_id}/large.webp
assets/{asset_id}/thumbnail.avif   (optional)
assets/{asset_id}/small.avif       (optional)
assets/{asset_id}/medium.avif      (optional)
assets/{asset_id}/large.avif       (optional)
```

R2 objects are immutable. Re-uploading creates a new asset ID — old variants are garbage-collected via R2 lifecycle rules.

## 14.8 Caching

* R2 variants are served through CDN with long `Cache-Control` (1 year, immutable)
* Asset metadata is cached in KV for fast lookups
* Blurhash placeholders are inlined in API responses for instant progressive rendering

## 14.9 Worker Resource Constraints

Cloudflare Workers have CPU time limits (50ms on free, 30s on paid). Image processing is bounded by:

* Maximum upload size: 10MB (enforced at the API layer)
* WASM codec initialization is cached across requests (module-level instantiation)
* Resize + encode per variant: ~50–200ms CPU depending on input size
* Total pipeline for 4 variants: typically under 2s CPU on Workers Paid plan
* If processing exceeds limits, the pipeline can defer variant generation to a Queue consumer Worker

---

# 15. Authentication & Authorization

Microsoft Entra ID authentication.

RBAC enforces permissions.

AI actions respect RBAC.

---

# 16. Plugin System

Plugins extend:

* routes
* schema fields
* admin UI
* lifecycle hooks
* AI tools

Plugins run sandboxed.

---

# 17. Ultra-Low-Latency Multi-Tier Caching

Hierarchy:

Browser → CDN → KV → Memory → D1

Features:

* versioned cache keys
* tag invalidation
* stale-while-revalidate
* locale-aware snapshots
* dynamic TTLs that shrink as scheduled publish/unpublish transitions approach (see §8.3)

---

# 18. Snapshot Architecture

Snapshots built per:

* collection
* locale
* query pattern

Snapshots include:

* resolved relations
* localized content
* lifecycle filtering

Writes trigger selective tag-based invalidation. Scheduled transitions use dynamic TTLs and Durable Object alarms for proactive invalidation (see §8).

---

# 19. ArkType Unified Schema System

ArkType provides:

* shared command schemas
* shared query schemas
* AI tool schemas
* Elysia route validation
* compile-time TypeScript types

This ensures consistency across:

UI ↔ API ↔ AI ↔ Sync Engine

---

# 20. Cost Optimization Strategy

Principle:

CDN is the primary runtime.

Targets:

* > 90% CDN served traffic
* KV reads < 5%
* D1 reads < 1%
* Worker CPU < 5ms/request

---

# 21. Security

* JWT validation
* RBAC enforcement
* CSRF protection
* rate limiting
* audit logging
* AI action auditing

---

# 22. Observability

* request tracing
* cache metrics
* publish scheduler alarm logs
* sync logs
* AI logs (via Cloudflare AI Gateway analytics)

---

# 23. Performance Goals

* Cached API < 50ms
* Global API < 100ms
* Cache hit ratio > 80%
* Image upload + WASM processing pipeline < 3s (4 WebP variants)
* Image variant CDN delivery < 50ms (immutable cache)
* Offline sync recovery < 5s

---

# 24. Deployment Model

EdgeCMS deploys as a single Cloudflare Worker:

* CMS Worker (ElysiaJS — includes AI Gateway routes and Publish Scheduler Durable Object)

All functionality (API, admin serving, AI operations, publish scheduling) is consolidated into one Worker deployment. LLM calls are routed through Cloudflare AI Gateway to external providers (Qwen / Gemini).

Managed via Wrangler.

Supports dev / staging / production.

---

# 25. Roadmap

## Phase 1

* core CMS
* localization
* relationships
* command engine
* offline sync
* caching
* scheduling
* image optimization pipeline (WASM WebP/AVIF conversion + R2 storage + D1 metadata sync)

## Phase 2

* advanced AI workflows
* versioning
* webhooks
* multi-tenant support

---

# 26. Success Metrics

EdgeCMS succeeds when:

* CDN serves >90% public requests
* offline editing is reliable
* AI generates valid commands
* cross-collection edits are consistent
* scheduled publishing is deterministic
* costs scale predictably

---

# 🚀 End of EdgeCMS v2.1 PRD

This document defines the complete functional and architectural specification for EdgeCMS and is suitable for direct engineering implementation.
