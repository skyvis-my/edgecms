# PRD Gap Closure Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Close the remaining gaps between the EdgeCMS PRD v2.1 and the current implementation.

**Architecture:** Five workstreams addressing DB-driven RBAC, AI provider failover, observability improvements, and plugin system enhancements. Each workstream is independent and can be parallelized. All changes follow existing patterns (3-layer slices, ArkType validation, Bun test with vi.mock, cache-bypass imports).

**Tech Stack:** ElysiaJS, Drizzle ORM (D1/SQLite), CASL, ArkType, Bun Test, Cloudflare Workers

---

## Workstream 1: DB-Driven RBAC (roles + permissions tables)

Currently roles are hardcoded string enums. The PRD §9 specifies `roles` and `permissions` tables. This workstream adds DB-driven custom roles with per-collection permission granularity.

### Task 1: Add roles and permissions schema

**Files:**
- Create: `apps/api/src/database/schema/rbac.schema.ts`
- Modify: `apps/api/src/database/schema/index.ts` (add export)

**Step 1: Write the schema file**

```typescript
import { index, sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core'
import { tenants } from './tenants.schema'

export const roles = sqliteTable('roles', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id').notNull().references(() => tenants.id),
  name: text('name').notNull(),
  description: text('description'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
}, (table) => [
  index('roles_tenant_id_idx').on(table.tenantId),
  index('roles_tenant_name_idx').on(table.tenantId, table.name),
])

export const permissions = sqliteTable('permissions', {
  id: text('id').primaryKey(),
  roleId: text('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  subject: text('subject').notNull(),
  action: text('action').notNull(),
  conditions: text('conditions'),
  createdAt: text('created_at').notNull(),
}, (table) => [
  index('permissions_role_id_idx').on(table.roleId),
])
```

`subject` values: `'collection:*'`, `'collection:<slug>'`, `'entry:*'`, `'asset:*'`, `'user:*'`, `'settings:*'`
`action` values: `'create'`, `'read'`, `'update'`, `'delete'`, `'publish'`, `'manage'`
`conditions` is optional JSON for field-level restrictions (future use).

**Step 2: Export from schema index**

Add `export * from './rbac.schema'` to `apps/api/src/database/schema/index.ts`.

**Step 3: Generate migration**

Run: `cd apps/api && bun run db:generate`
Expected: New migration file `drizzle/migrations/0021_*.sql` with CREATE TABLE statements.

**Step 4: Apply migration locally**

Run: `cd apps/api && bun run db:migrate:local`
Expected: Migration applied successfully.

**Step 5: Commit**

```bash
git add apps/api/src/database/schema/rbac.schema.ts apps/api/src/database/schema/index.ts apps/api/drizzle/
git commit -m "feat(schema): add roles and permissions tables for DB-driven RBAC"
```

---

### Task 2: Add RBAC repository

**Files:**
- Create: `apps/api/src/auth/rbac.repository.ts`
- Create: `apps/api/src/tests/auth/rbac.repository.test.ts`

**Step 1: Write failing tests**

Test cases:
- `findRolesByTenant` returns roles for a given tenant
- `findPermissionsByRole` returns permissions for a role ID
- `createRole` inserts a role and returns it
- `createPermission` inserts a permission and returns it
- `deleteRole` deletes a role by ID (cascade deletes permissions)
- `findRoleByTenantAndName` returns null when not found

Use `createChainableDb()` pattern from existing tests. Use `asMockedObj` for type-safe mocking.

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/auth/rbac.repository.test.ts`
Expected: FAIL — module not found.

**Step 3: Implement repository**

Follow existing repository pattern (pure Drizzle queries, no business logic). Each method takes `db: Database` as first param.

```typescript
import type { Database } from '@/database/db'
import { roles, permissions } from '@/database/schema'
import { eq, and } from 'drizzle-orm'

export const rbacRepository = {
  async findRolesByTenant(db: Database, tenantId: string) { ... },
  async findPermissionsByRole(db: Database, roleId: string) { ... },
  async findRoleByTenantAndName(db: Database, tenantId: string, name: string) { ... },
  async createRole(db: Database, role: NewRole) { ... },
  async createPermission(db: Database, permission: NewPermission) { ... },
  async deleteRole(db: Database, roleId: string) { ... },
  async updateRole(db: Database, roleId: string, updates: Partial<Role>) { ... },
}
```

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/auth/rbac.repository.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/auth/rbac.repository.ts apps/api/src/tests/auth/rbac.repository.test.ts
git commit -m "feat(auth): add RBAC repository for roles and permissions"
```

---

### Task 3: Add RBAC service

**Files:**
- Create: `apps/api/src/auth/rbac.service.ts`
- Create: `apps/api/src/tests/auth/rbac.service.test.ts`

**Step 1: Write failing tests**

Test cases:
- `getRolesForTenant` returns roles with permission counts
- `createCustomRole` validates name uniqueness per tenant, generates ID, timestamps
- `deleteCustomRole` prevents deleting built-in roles
- `getEffectivePermissions` merges base role permissions with custom role permissions
- `canPerformAction` checks a specific subject+action against effective permissions
- Returns error envelope when role not found

Mock `rbacRepository` using `vi.mock()` + `asMockedObj`.

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/auth/rbac.service.test.ts`
Expected: FAIL.

**Step 3: Implement service**

Key logic:
- Built-in roles (`viewer`, `editor`, `admin`, `owner`) have hardcoded base permissions (migrate from current `rbac.ts` logic)
- Custom roles extend a base role with additional or restricted permissions
- `getEffectivePermissions(db, tenantId, roleName)` resolves the full permission set
- Wildcard matching: `collection:*` grants access to all collections

```typescript
export const rbacService = {
  async getRolesForTenant(db: Database, tenantId: string) { ... },
  async createCustomRole(db: Database, tenantId: string, input: CreateRoleInput) { ... },
  async deleteCustomRole(db: Database, roleId: string) { ... },
  async getEffectivePermissions(db: Database, tenantId: string, roleName: string) { ... },
  async canPerformAction(db: Database, tenantId: string, roleName: string, subject: string, action: string) { ... },
}
```

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/auth/rbac.service.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/auth/rbac.service.ts apps/api/src/tests/auth/rbac.service.test.ts
git commit -m "feat(auth): add RBAC service with custom roles and permission resolution"
```

---

### Task 4: Integrate DB-driven RBAC into authorization middleware

**Files:**
- Modify: `apps/api/src/auth/authorization.ts` (extend `createAuthorizationAbility` to accept DB permissions)
- Modify: `apps/api/src/app.ts` (call `rbacService.getEffectivePermissions` during auth check)
- Modify: `apps/api/src/tests/auth/auth.middleware.test.ts` (add test cases)

**Step 1: Write failing tests**

Add test cases to existing auth middleware tests:
- User with custom role `content-editor` that has `collection:blog` + `update` permission can update blog entries
- User with custom role that lacks `collection:settings` + `read` cannot access settings collection
- Built-in roles continue to work as before (regression tests)

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/auth/auth.middleware.test.ts`
Expected: New tests FAIL.

**Step 3: Extend authorization to accept DB permissions**

Modify `createAuthorizationAbility` to accept an optional `customPermissions` array. For each permission, call `ability.can(action, subject)`. Keep backward compatibility — if no custom permissions are passed, behave exactly as before.

In `app.ts`, after resolving tenant role, call `rbacService.getEffectivePermissions()` and pass results to `createAuthorizationAbility`.

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/auth/`
Expected: ALL PASS (new + existing).

**Step 5: Commit**

```bash
git add apps/api/src/auth/authorization.ts apps/api/src/app.ts apps/api/src/tests/auth/
git commit -m "feat(auth): integrate DB-driven permissions into authorization middleware"
```

---

### Task 5: Add RBAC admin controller

**Files:**
- Create: `apps/api/src/auth/rbac.controller.ts`
- Create: `apps/api/src/tests/auth/rbac.controller.test.ts`
- Modify: `apps/api/src/app.ts` (mount controller)

**Step 1: Write failing tests**

Test the following routes:
- `GET /api/tenants/:slug/admin/roles` — lists roles for tenant
- `POST /api/tenants/:slug/admin/roles` — creates custom role (requires admin/owner)
- `DELETE /api/tenants/:slug/admin/roles/:roleId` — deletes custom role (requires admin/owner)
- `GET /api/tenants/:slug/admin/roles/:roleId/permissions` — lists permissions for role

Use Elysia `app.handle(new Request(...))` pattern.

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/auth/rbac.controller.test.ts`
Expected: FAIL.

**Step 3: Implement controller**

Thin controller following existing patterns — parse input, call service, return response envelope.

**Step 4: Mount in app.ts**

Add `rbacController` to the tenant-scoped admin group.

**Step 5: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/auth/`
Expected: ALL PASS.

**Step 6: Commit**

```bash
git add apps/api/src/auth/rbac.controller.ts apps/api/src/tests/auth/rbac.controller.test.ts apps/api/src/app.ts
git commit -m "feat(auth): add RBAC admin controller for role and permission management"
```

---

## Workstream 2: AI Provider Failover

The PRD §12 implies both Qwen and Gemini are available. Currently there is no automatic failover if the primary provider fails.

### Task 6: Add provider failover to AI registry

**Files:**
- Modify: `apps/api/src/ai/providers/registry.ts`
- Create: `apps/api/src/tests/ai/provider-failover.test.ts`

**Step 1: Write failing tests**

Test cases:
- When Qwen is configured and healthy, uses Qwen
- When Qwen call throws, retries once then falls back to Gemini (if configured)
- When only Gemini is configured and fails, throws with clear error
- Failover logs the switch via `logger.warn`
- Max 1 retry per provider before failover

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/ai/provider-failover.test.ts`
Expected: FAIL.

**Step 3: Implement failover wrapper**

Add a `withFailover` wrapper function in registry.ts:

```typescript
export function createFailoverModel(
  primary: () => LanguageModel,
  fallback: (() => LanguageModel) | undefined,
  tier: ModelTier
): LanguageModel {
  // Returns a LanguageModel proxy that:
  // 1. Calls primary
  // 2. On error, logs warning and retries once
  // 3. On second error, calls fallback if available
  // 4. If no fallback, throws original error
}
```

Modify `getModel()` to wrap the selected model with `createFailoverModel` when both providers are configured.

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/ai/provider-failover.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/ai/providers/registry.ts apps/api/src/tests/ai/provider-failover.test.ts
git commit -m "feat(ai): add cross-provider failover for AI model calls"
```

---

## Workstream 3: Observability Improvements

### Task 7: Add W3C traceparent propagation

**Files:**
- Modify: `apps/api/src/observability/tracing.ts`
- Modify: `apps/api/src/tests/observability/tracing.test.ts` (or create)

**Step 1: Write failing tests**

Test cases:
- `getOrCreateRequestId` extracts trace ID from `traceparent` header (W3C format: `00-{traceId}-{spanId}-{flags}`)
- Falls back to `x-request-id` when `traceparent` is missing
- Falls back to generated UUID when both are missing
- `createTraceparentHeader` generates valid W3C traceparent string
- Sets both `x-request-id` and `traceparent` on responses

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/observability/tracing.test.ts`
Expected: FAIL.

**Step 3: Implement traceparent support**

```typescript
const TRACEPARENT_REGEX = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/

export function getOrCreateRequestId(request: Request): string {
  const traceparent = request.headers.get('traceparent')
  if (traceparent) {
    const match = traceparent.match(TRACEPARENT_REGEX)
    if (match) return match[1] // extract traceId
  }
  return request.headers.get('x-request-id') ?? crypto.randomUUID()
}

export function createTraceparentHeader(traceId: string): string {
  const spanId = crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  return `00-${traceId.replace(/-/g, '').padEnd(32, '0').slice(0, 32)}-${spanId}-01`
}
```

Update `app.ts` response headers to set both `x-request-id` and `traceparent`.

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/observability/tracing.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/observability/tracing.ts apps/api/src/tests/observability/ apps/api/src/app.ts
git commit -m "feat(observability): add W3C traceparent header propagation"
```

---

### Task 8: Add per-request metric aggregation

**Files:**
- Modify: `apps/api/src/observability/metrics.ts`
- Modify: `apps/api/src/tests/observability/metrics.test.ts` (or create)

**Step 1: Write failing tests**

Test cases:
- `createRequestMetrics()` returns a fresh collector
- Collector accumulates counters across multiple `increment` calls
- `flush()` writes all accumulated counters to the configured sink in one batch
- `flush()` resets the collector
- Concurrent increments don't lose data

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/observability/metrics.test.ts`
Expected: FAIL.

**Step 3: Implement per-request metrics**

Add `RequestMetrics` class that collects counters during a single request lifecycle and flushes them at the end via `afterHandle`. This avoids per-increment KV writes.

```typescript
export class RequestMetrics {
  private counters = new Map<string, number>()

  increment(name: string, labels: Record<string, string> = {}) { ... }
  flush(sink: MetricSink) { ... }
  snapshot(): Map<string, number> { ... }
}

export function createRequestMetrics(): RequestMetrics {
  return new RequestMetrics()
}
```

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/observability/metrics.test.ts`
Expected: PASS.

**Step 5: Integrate into app.ts afterHandle**

Wire `createRequestMetrics()` in `onBeforeHandle`, flush in `afterHandle`.

**Step 6: Commit**

```bash
git add apps/api/src/observability/metrics.ts apps/api/src/tests/observability/ apps/api/src/app.ts
git commit -m "feat(observability): add per-request metric aggregation with batch flush"
```

---

## Workstream 4: Plugin System Enhancements

### Task 9: Add plugin field type extension support

**Files:**
- Modify: `apps/api/src/plugins/trusted-plugin-catalog.ts` (add `fields` to `TrustedPluginDefinition`)
- Modify: `apps/api/src/plugins/plugin-loader.ts` (load and expose field definitions)
- Create: `apps/api/src/tests/plugins/plugin-fields.test.ts`

**Step 1: Write failing tests**

Test cases:
- Plugin with `fields` key registers custom field types
- `getLoadedPluginFields()` returns all registered field definitions
- Field definitions include `type`, `label`, `validator` (ArkType schema), `defaultValue`
- Fields from disabled plugins are not returned

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/plugins/plugin-fields.test.ts`
Expected: FAIL.

**Step 3: Implement field type extension**

Add to `TrustedPluginDefinition`:

```typescript
export interface TrustedPluginFieldType {
  type: string              // e.g., 'color-picker', 'code-editor'
  label: string
  validator: Type           // ArkType schema for field value validation
  defaultValue?: unknown
}

export interface TrustedPluginDefinition {
  hooks: Partial<Record<HookName, PluginHook>>
  aiTools?: TrustedPluginAiTool[]
  routes?: Record<string, TrustedPluginRouteFactory>
  fields?: TrustedPluginFieldType[]   // NEW
}
```

In `plugin-loader.ts`, collect field types during `loadPlugins()` and expose via `getLoadedPluginFields()`.

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/plugins/plugin-fields.test.ts`
Expected: PASS.

**Step 5: Commit**

```bash
git add apps/api/src/plugins/ apps/api/src/tests/plugins/plugin-fields.test.ts
git commit -m "feat(plugins): add field type extension support to plugin system"
```

---

### Task 10: Add a working plugin to the catalog

**Files:**
- Modify: `apps/api/src/plugins/trusted-plugin-catalog.ts` (add `seo-metadata` plugin)
- Modify: `apps/api/src/tests/plugins/plugins.controller.test.ts` (add integration test)

**Step 1: Write failing test**

Test that the `seo-metadata` plugin:
- Registers `beforeCommand` hook that auto-generates slug from title on `createEntry`
- Exposes an AI tool `pluginGenerateSeoMetadata` that produces `updateEntry` commands
- Registers a field type `seo-preview` with ArkType validator
- Has a health route at `/api/admin/plugins/seo-metadata/health`

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/plugins/plugins.controller.test.ts`
Expected: FAIL.

**Step 3: Implement the seo-metadata plugin**

Add to the trusted catalog:

```typescript
'seo-metadata': {
  hooks: {
    beforeCommand(ctx) {
      // Auto-generate slug from title if missing
    },
  },
  aiTools: [{
    name: 'pluginGenerateSeoMetadata',
    description: 'Generate SEO title, description, and keywords for an entry',
    parameters: type({ entryId: 'string', collectionSlug: 'string' }),
    toCommands: (args) => [{
      type: 'updateEntry',
      payload: { id: args.entryId, collectionSlug: args.collectionSlug, data: {} },
    }],
  }],
  fields: [{
    type: 'seo-preview',
    label: 'SEO Preview',
    validator: type({ title: 'string', description: 'string', url: 'string' }),
    defaultValue: { title: '', description: '', url: '' },
  }],
  routes: {
    health: () => new Elysia().get('/api/admin/plugins/seo-metadata/health', () => ({
      success: true,
      data: { plugin: 'seo-metadata', status: 'healthy' },
    })),
  },
}
```

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/plugins/`
Expected: ALL PASS.

**Step 5: Commit**

```bash
git add apps/api/src/plugins/trusted-plugin-catalog.ts apps/api/src/tests/plugins/
git commit -m "feat(plugins): add seo-metadata plugin to trusted catalog"
```

---

## Workstream 5: Minor Security & Quality

### Task 11: Seed built-in roles on first tenant creation

**Files:**
- Modify: `apps/api/src/tenants/tenants.service.ts` (seed roles after tenant creation)
- Modify: `apps/api/src/tests/tenants/tenants.service.test.ts` (add test)

**Step 1: Write failing test**

Test that `createTenant` seeds four built-in roles (`viewer`, `editor`, `admin`, `owner`) with their default permissions.

**Step 2: Run tests to verify they fail**

Run: `cd apps/api && bun test src/tests/tenants/tenants.service.test.ts`
Expected: New test FAIL.

**Step 3: Implement role seeding**

After inserting the tenant, call `rbacService.seedBuiltInRoles(db, tenantId)` which creates the four built-in roles and their permission rows.

**Step 4: Run tests to verify they pass**

Run: `cd apps/api && bun test src/tests/tenants/`
Expected: ALL PASS.

**Step 5: Commit**

```bash
git add apps/api/src/tenants/tenants.service.ts apps/api/src/auth/rbac.service.ts apps/api/src/tests/
git commit -m "feat(tenants): seed built-in RBAC roles on tenant creation"
```

---

## Summary

| Task | Workstream | Description | Effort |
|------|-----------|-------------|--------|
| 1 | RBAC | Schema: roles + permissions tables | Small |
| 2 | RBAC | Repository layer | Small |
| 3 | RBAC | Service layer with permission resolution | Medium |
| 4 | RBAC | Integrate into auth middleware | Medium |
| 5 | RBAC | Admin controller for role management | Medium |
| 6 | AI | Cross-provider failover | Small |
| 7 | Observability | W3C traceparent propagation | Small |
| 8 | Observability | Per-request metric aggregation | Small |
| 9 | Plugins | Field type extension support | Small |
| 10 | Plugins | Working seo-metadata plugin | Small |
| 11 | RBAC | Seed built-in roles on tenant creation | Small |

**Dependency order:** Task 1 → 2 → 3 → 4 → 5 → 11 (RBAC chain). Tasks 6, 7, 8, 9, 10 are independent and can run in parallel with each other and with the RBAC chain.
