# EdgeCMS Phase 2 – APM Specifications
**Last Modification:** Plan creation by the Planner Agent.

---

## 1. Scheduled Publishing

See PRD §8 for full specification. Key implementation decisions:

### 1.1 Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> draft
    draft --> scheduled: schedulePublish (sets publishAt)
    draft --> published: publishNow
    scheduled --> published: publishAt reached OR publishNow
    scheduled --> draft: cancelSchedule
    published --> archived: unpublishNow OR unpublishAt reached
    published --> draft: unpublishNow (to draft)
    archived --> draft: revert to draft
```

Valid transitions enforced by `lifecycle.service.ts`. Invalid transitions return descriptive errors.

### 1.2 Mechanism: Durable Object Alarms (not Cron)

Per PRD §8.4, use a Durable Object with `alarm()` instead of a separate Scheduler Worker with Cron Triggers. This provides:
- Exact-time transition firing (not minute-granularity polling)
- Event-driven, no idle cost
- Sorted queue of pending transitions with chained alarms

The existing `wrangler.scheduler.toml` Cron approach from the Phase 1 plan is superseded. The Publish Scheduler DO runs within the CMS Worker.

### 1.3 Dynamic Cache TTLs

Per PRD §8.3:
- Query nearest future `publishAt` or `unpublishAt` for the collection
- Set `max-age` = `min(default_ttl, seconds_until_next_transition)`
- KV snapshot TTLs capped between 60s and 3600s

### 1.4 Entry Schema Additions

| Column | Type | Description |
|---|---|---|
| `publish_at` | TEXT (ISO 8601) nullable | Scheduled publish timestamp |
| `unpublish_at` | TEXT (ISO 8601) nullable | Scheduled unpublish timestamp |

Status enum values: `draft`, `scheduled`, `published`, `archived`

---

## 2. Entry Versioning

### 2.1 Version Lifecycle

The existing `entry_versions` table stores snapshots on every update. Phase 2 adds:
- **Browsing:** API endpoint to list versions for an entry with pagination
- **Diff:** Field-level diff between any two versions (reuses diff service from command engine)
- **Rollback:** Creates a new version with data from a previous version (does not delete intermediate versions)

### 2.2 Retention Policy

Dual retention with both policies enforced:

| Policy | Default | Description |
|---|---|---|
| Keep-N | 50 | Maximum versions retained per entry |
| Time-based | 90 days | Versions older than this are eligible for pruning |

Retention enforcement:
- Runs after each new version creation
- Deletes versions exceeding keep-N limit (oldest first)
- Deletes versions older than time-based threshold
- Never deletes the current (latest) version regardless of age

---

## 3. AI Workflows

### 3.1 Provider Strategy

| Priority | Provider | Models | Use Case |
|---|---|---|---|
| Primary | Qwen (DashScope) | Qwen-Turbo, Qwen3 235B A22B, Qwen3 Max | All tiers |
| Fallback | Google Gemini | Gemini 2.0 Flash, Gemini 2.5 Flash | When Qwen unavailable |

Provider-agnostic via Vercel AI SDK. Swappable via environment configuration without code changes.

### 3.2 Model Router Tiers

| Tier | Command Types | Primary Model | Fallback Model |
|---|---|---|---|
| Nano | `createEntry`, `updateEntry`, `deleteEntry`, `publishNow`, `unpublishNow` | Qwen-Turbo | Gemini 2.0 Flash |
| Mid | `bulkUpdate`, `linkRelation`, `unlinkRelation`, `schedulePublish`, localization generation | Qwen3 235B A22B | Gemini 2.5 Flash |
| Heavy | `transaction`, cross-collection operations, complex reasoning | Qwen3 Max | Gemini 2.5 Flash |

Router selects tier based on command type complexity. Falls back to next provider on failure.

### 3.3 Tool Definitions

AI tools are defined using ArkType schemas (unified with API validation). Each tool maps to a command type:

```typescript
// Example: tools/create-entry.ts
import { type } from 'arktype'

export const createEntryTool = {
  name: 'createEntry',
  description: 'Create a new entry in a collection',
  parameters: type({
    collectionSlug: 'string',
    data: 'Record<string, unknown>',
    locale: 'string | undefined',
  }),
}
```

An adapter layer bridges ArkType schemas to the Vercel AI SDK's expected Zod format.

### 3.4 AI Gateway Integration

All LLM calls route through Cloudflare AI Gateway:
- Response caching for identical prompts
- Rate limiting per tenant (when multi-tenant enabled)
- Request/response logging for observability
- Fallback routing on provider errors

### 3.5 Admin UI Surfaces

| Surface | Location | Interaction Pattern |
|---|---|---|
| Chat | Dedicated AI assistant panel | Conversational — user describes intent, AI generates commands |
| Command Palette | Global keyboard shortcut (Cmd+K) | Quick actions — user types command, AI interprets and generates envelope |
| Inline Editor | Within entry edit form | Contextual — AI suggests edits to current entry fields |

All three surfaces produce command envelopes that go through the standard command engine.

---

## 4. Webhooks

### 4.1 Event Catalog

| Event | Trigger | Payload Includes |
|---|---|---|
| `entry.created` | Entry creation command | Entry data, collection slug |
| `entry.updated` | Entry update command | Entry data (before/after), changed fields |
| `entry.deleted` | Entry deletion command | Entry ID, collection slug |
| `entry.published` | Publish transition | Entry data, collection slug |
| `entry.unpublished` | Unpublish transition | Entry ID, collection slug |
| `entry.scheduled` | Schedule command | Entry ID, publishAt/unpublishAt |
| `entry.bulk_updated` | Bulk update command | Entry IDs, collection slug, change summary |
| `relation.linked` | Link relation command | Source/target entry IDs, relation type |
| `relation.unlinked` | Unlink relation command | Source/target entry IDs |
| `collection.created` | Collection creation | Collection definition |
| `collection.updated` | Collection schema change | Collection definition (before/after) |
| `collection.deleted` | Collection deletion | Collection slug |

### 4.2 Payload Schema

```typescript
{
  id: string           // Unique event ID
  event: string        // Dot-notation event name
  timestamp: string    // ISO 8601
  tenant: string       // Tenant slug (when multi-tenant)
  data: {
    before?: unknown   // Previous state (for updates)
    after?: unknown    // New state
    metadata?: unknown // Additional context
  }
}
```

### 4.3 Delivery Architecture

```mermaid
flowchart LR
    CommandEngine --> EventBus
    EventBus --> QueueProducer
    QueueProducer --> CloudflareQueue[Cloudflare Queue]
    CloudflareQueue --> QueueConsumer[Queue Consumer Worker]
    QueueConsumer --> WebhookEndpoint[Subscriber Endpoint]
    QueueConsumer --> DeadLetterQueue[Dead Letter Queue]
```

### 4.4 Retry Configuration

| Setting | Scope | Default |
|---|---|---|
| `maxRetries` | Global + per-webhook override | 5 |
| `retryBackoff` | Global + per-webhook override | Exponential: 10s, 30s, 90s, 270s, 810s |
| `timeout` | Global + per-webhook override | 30s |

Per-webhook config overrides global defaults. Failed deliveries after all retries go to dead letter queue.

### 4.5 Webhook Registration Schema

```typescript
{
  id: string
  url: string              // HTTPS endpoint
  events: string[]         // Event filter (e.g., ["entry.created", "entry.updated"])
  secret: string           // HMAC signing secret
  headers: Record<string, string>  // Custom headers (e.g., auth tokens)
  enabled: boolean
  retryConfig?: {          // Per-webhook overrides
    maxRetries?: number
    retryBackoff?: string
    timeout?: number
  }
}
```

---

## 5. Multi-Tenant Architecture

### 5.1 Tenant Model

```mermaid
erDiagram
    TENANT ||--o{ TENANT_USER : has
    USER ||--o{ TENANT_USER : belongs_to
    TENANT ||--|| TENANT_RESOURCES : provisions

    TENANT {
        string id PK
        string slug UK
        string name
        string status
        string created_at
    }
    TENANT_USER {
        string tenant_id FK
        string user_id FK
        string role
    }
    TENANT_RESOURCES {
        string tenant_id FK
        string d1_database_id
        string kv_namespace_id
        string r2_bucket_name
    }
```

### 5.2 Database Isolation

| Resource | Isolation | Provisioning |
|---|---|---|
| D1 Database | One per tenant | Cloudflare API at runtime |
| KV Namespace | One per tenant | Cloudflare API at runtime |
| R2 Bucket | One per tenant | Cloudflare API at runtime |

Global database stores: tenant registry, user accounts, tenant-user membership, tenant resource mappings.

### 5.3 Tenant Resolution Flow

```mermaid
flowchart TD
    Request[Incoming Request] --> RouteMatch{Route pattern?}
    RouteMatch -->|/api/admin/...| GlobalAdmin[Global Admin - uses global DB]
    RouteMatch -->|/api/tenants/:slug/...| TenantResolve[Resolve tenant from slug]
    RouteMatch -->|/api/auth/...| GlobalAuth[Global Auth - uses global DB]
    TenantResolve --> LookupDB[Lookup tenant in global DB]
    LookupDB --> BindResources[Bind tenant D1/KV/R2]
    BindResources --> TenantContext[Set tenant context on request]
    TenantContext --> Handler[Route handler with tenant bindings]
```

Tenant middleware resolves slug → tenant record → resource bindings before any tenant-scoped handler executes.

### 5.4 Provisioning Flow

1. Super-admin creates tenant via `POST /api/admin/tenants`
2. System creates D1 database via Cloudflare API (`POST /accounts/{id}/d1/database`)
3. System creates KV namespace via Cloudflare API
4. System creates R2 bucket via Cloudflare API
5. System runs Drizzle migrations on new D1 database
6. System stores resource IDs in global `tenant_resources` table
7. Tenant is ready for use

### 5.5 Retrofit Strategy

Multi-tenant is implemented last. Retrofit approach:
- All existing services receive tenant context (D1/KV/R2 bindings) from middleware instead of static wrangler bindings
- Services become binding-agnostic: accept `db`, `kv`, `r2` as parameters
- Existing routes move under `/api/tenants/:tenantSlug/` prefix
- Auth remains global (shared user accounts across tenants)
- Cache keys and snapshot keys include tenant slug prefix
