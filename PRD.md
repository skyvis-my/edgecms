# 📘 PRODUCT REQUIREMENTS DOCUMENT

# **EdgeCMS — AI-Native Offline-First Cloudflare Headless CMS**

**Version:** 2.0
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
* TypeBox-driven schema consistency

EdgeCMS acts as a deterministic content operating system where humans and AI collaborate through structured commands validated by shared TypeBox schemas.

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
* Unified TypeBox schema across UI, API, and AI

## 2.2 Non-Goals

* Traditional monolithic CMS hosting
* Deep recursive graph traversal
* Runtime image processing
* Real-time collaborative editing (v1)

---

# 3. System Architecture Overview

## 3.1 Logical Architecture

```
Client → CDN Cache → CMS Worker → Multi-Tier Cache → D1 + R2
Admin App ↔ Local DB ↔ Sync Engine ↔ CMS Worker
AI Gateway Worker ↔ Tool Engine ↔ CMS Worker
Scheduler Worker → CMS Worker
```

## 3.2 Infrastructure Components

* CMS Worker (ElysiaJS)
* Scheduler Worker (Cron)
* AI Gateway Worker
* D1 relational database
* KV snapshot cache
* R2 asset storage
* CDN edge cache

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
* TypeBox schema system
* Tool-calling LLMs

## Admin

* React + Vite
* ShadCN UI
* TanStack Query
* IndexedDB / SQLite WASM
* TypeBox shared schemas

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

Entries support:

* draft
* scheduled
* published
* archived

Scheduler Worker:

* transitions lifecycle states
* triggers command execution
* invalidates snapshots

Public API serves only published content.

---

# 9. Database Design

Core tables:

* users / roles / permissions
* collections / fields
* entries / entry_versions
* relations
* assets / asset_variants
* processed_commands
* audit_log
* change_log
* schema_snapshots
* cache_tags

Entries store JSON with localized fields.

---

# 10. Command-Based Editing System

## 10.1 Command Model

All mutations are typed commands validated by TypeBox.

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

TypeBox schemas enforce:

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

AI generates structured commands via shared TypeBox schemas.

## 12.2 AI Capabilities

* single object updates
* bulk collection updates
* cross-collection transactions
* localization generation
* relationship navigation
* scheduling assistance

## 12.3 AI Gateway

Separate Worker builds context packs and executes tools.

AI never mutates DB directly.

---

# 13. API Design

## Public API

```
GET /api/public/:collection
GET /api/public/:collection/:id
```

Singleton:

```
GET /api/public/:singleton
```

## Admin API

```
POST /api/admin/commands
GET /api/admin/sync/pull
```

Additional CRUD endpoints supported.

All validated via TypeBox.

---

# 14. Image Processing Pipeline

Uploads generate immutable R2 variants:

* thumbnail
* small
* medium
* large

Assets are aggressively cached.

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

Writes and scheduling trigger selective invalidation.

---

# 19. TypeBox Unified Schema System

TypeBox provides:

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
* scheduler logs
* sync logs
* AI logs

---

# 23. Performance Goals

* Cached API < 50ms
* Global API < 100ms
* Cache hit ratio > 80%
* Upload pipeline < 2s
* Offline sync recovery < 5s

---

# 24. Deployment Model

EdgeCMS deploys as:

* CMS Worker
* Scheduler Worker
* AI Gateway Worker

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

## Phase 2

* advanced AI workflows
* versioning
* webhooks
* multi-tenant support
* GraphQL plugin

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

# 🚀 End of EdgeCMS v2.0 PRD

This document defines the complete functional and architectural specification for EdgeCMS and is suitable for direct engineering implementation.
