# MVP Production Release Plan

**Date:** 2026-02-27
**Goal:** Close all remaining production gaps so EdgeCMS can be deployed to production.

**Current State:**
- Build: PASS (admin Vite + API tsc)
- TypeScript: 0 errors
- Tests: 1,240 pass, 0 fail (96 API + 80 admin files)
- CORS: Fixed (now env-configurable via `CORS_ALLOWED_ORIGINS`)
- Security headers: Added (CSP, X-Frame-Options, X-Content-Type-Options, etc.)

---

## Phase 1: Critical Deployment Blockers (P0)

### Task 1: Add CI/CD Pipeline (GitHub Actions)

No CI/CD exists. Create workflows for build, test, lint, typecheck, and deployment.

**Files:**
- Create: `.github/workflows/ci.yml`
- Create: `.github/workflows/deploy-staging.yml`
- Create: `.github/workflows/deploy-production.yml`

**Step 1:** Create `.github/workflows/ci.yml` with jobs:
- `lint`: `bun install && bun run lint`
- `typecheck`: `bun install && bun run typecheck`
- `test-api`: `cd apps/api && bun test`
- `test-admin`: `cd apps/admin && bun test src`
- `build`: `bun run build`
- Triggers: push to `main`, pull requests

**Step 2:** Create `.github/workflows/deploy-staging.yml`:
- Trigger: push to `main`
- Jobs: run CI first, then `cd apps/api && bun run deploy:staging`
- Requires: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets

**Step 3:** Create `.github/workflows/deploy-production.yml`:
- Trigger: manual (`workflow_dispatch`) or tag push
- Jobs: run CI first, then `cd apps/api && bun run deploy:production`
- Requires: manual approval step

**Step 4:** Verify by pushing to a test branch.

---

### Task 2: Configure Staging/Production Wrangler Environments

Replace placeholder IDs in `wrangler.toml` with instructions for provisioning real resources.

**Files:**
- Modify: `apps/api/wrangler.toml`
- Create: `docs/deployment-runbook.md`

**Step 1:** Create `docs/deployment-runbook.md` documenting:
- How to create D1 databases for staging/production:
  ```bash
  wrangler d1 create edgecms-db-staging
  wrangler d1 create edgecms-db-production
  ```
- How to create KV namespaces:
  ```bash
  wrangler kv namespace create CACHE --env staging
  wrangler kv namespace create CACHE --env production
  ```
- How to create R2 buckets:
  ```bash
  wrangler r2 bucket create edgecms-media-staging
  wrangler r2 bucket create edgecms-media-production
  ```
- How to set secrets:
  ```bash
  wrangler secret put BETTER_AUTH_SECRET --env production
  wrangler secret put CORS_ALLOWED_ORIGINS --env production
  wrangler secret put BASE_URL --env production
  ```
- How to run migrations:
  ```bash
  cd apps/api && bun run db:migrate:remote
  ```

**Step 2:** Add Vectorize and Durable Object overrides for staging/production in wrangler.toml.

**Step 3:** Add Cloudflare Queue overrides for staging/production in wrangler.toml.

---

### Task 3: Add Missing Environment Variables to envSchema

7 env vars used in code are missing from the validation schema.

**Files:**
- Modify: `apps/api/src/env.ts`

**Step 1:** Add the following to `envSchema`:
- `SUPER_ADMIN_EMAILS` — used in `app.ts` for authorization
- `SUPER_ADMIN_DEV_MODE` — used for dev bypasses
- `CORS_ALLOWED_ORIGINS` — used in `app.ts` for CORS
- `BASE_URL` — used in `app.ts` for CORS origin matching
- `CF_API_TOKEN` — used in vector-search service
- `CLOUDFLARE_ACCOUNT_ID` — used in vector-search service

**Step 2:** Verify typecheck passes.

---

### Task 4: Add API Version Header

No API version information in responses. Important for debugging and client compatibility.

**Files:**
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/health.ts`

**Step 1:** Add `X-API-Version` header in the `onAfterHandle` hook:
```typescript
headers['X-API-Version'] = '1.0.0'
```

**Step 2:** Include `version` in health check response:
```typescript
return { status, timestamp, version: '1.0.0', subsystems }
```

---

## Phase 2: Operational Hardening (P1)

### Task 5: Implement Rich Text Editor

The `richtext` field type is a plain `<Textarea>` with "coming soon" placeholder. This is the most visible MVP gap for content editors.

**Files:**
- Modify: `apps/admin/package.json` (add TipTap dependency)
- Replace: `apps/admin/src/features/entries/components/field-renderers/text-field.tsx` (RichTextField)
- Create: `apps/admin/src/features/entries/components/field-renderers/rich-text-editor.tsx`
- Test: `apps/admin/src/features/entries/components/field-renderers/rich-text-editor.test.tsx`

**Step 1:** Install TipTap:
```bash
cd apps/admin && bun add @tiptap/react @tiptap/starter-kit @tiptap/extension-link @tiptap/extension-image @tiptap/extension-placeholder
```

**Step 2:** Create `rich-text-editor.tsx` with:
- TipTap editor with StarterKit (headings, bold, italic, lists, code, blockquote)
- Link and Image extensions
- Toolbar with formatting buttons
- Output as HTML string stored in entry field value
- Accepts `disabled` prop for read-only mode
- Dark mode support via Tailwind prose classes

**Step 3:** Update `RichTextField` in `text-field.tsx` to render the new editor component instead of `<Textarea>`.

**Step 4:** Write test asserting the editor renders, accepts input, and outputs HTML.

**Step 5:** Verify admin build succeeds and field renders in entry form.

---

### Task 6: Capture Before-State in Command Events

The only remaining TODO in production code. Webhook consumers can't see what changed on updates.

**Files:**
- Modify: `apps/api/src/commands/engine.ts`
- Modify: `apps/api/src/commands/handlers/entry-handlers.ts` (or relevant handler)
- Test: Update existing command engine tests

**Step 1:** In update handlers (`updateEntry`, `updateField`, `setEntryStatus`, etc.), read the current entity state _before_ applying the mutation.

**Step 2:** Pass `before` state through the handler result alongside `after`.

**Step 3:** Update the event emission in `engine.ts:391` to use the captured before-state:
```typescript
await eventBus.emit(eventType, {
  before: handlerResult.before ?? null,
  after: handlerResult.data,
  metadata: eventMetadata,
})
```

**Step 4:** Add test asserting webhook events for updates include non-null `before` with the previous state.

---

### Task 7: Structured Logging

Replace ad-hoc `console.log/warn/error` with structured JSON logging suitable for Cloudflare Workers and Logpush.

**Files:**
- Create: `apps/api/src/observability/logger.ts`
- Modify: All files with `console.log/warn/error` (14 instances in API)
- Modify: `apps/api/src/app.ts` (add request logging)

**Step 1:** Create a lightweight structured logger:
```typescript
export const logger = {
  info(message: string, context?: Record<string, unknown>) { ... },
  warn(message: string, context?: Record<string, unknown>) { ... },
  error(message: string, context?: Record<string, unknown>) { ... },
}
```
Each method outputs a single-line JSON object with `{ level, message, timestamp, requestId, ...context }`.

**Step 2:** Replace all `console.log/warn/error` calls in `apps/api/src/` with structured `logger.*` calls.

**Step 3:** Add request-level structured logging in `onAfterHandle`:
```typescript
logger.info('request_completed', {
  method, path, status, durationMs, requestId, tenantSlug
})
```

**Step 4:** Verify no raw `console.log` statements remain outside tests.

---

### Task 8: Add Consistent Loading Skeletons

Skeleton component exists but isn't consistently used across pages.

**Files:**
- Create: `apps/admin/src/components/table-skeleton.tsx`
- Create: `apps/admin/src/components/form-skeleton.tsx`
- Modify: Route components that show "Loading..." text

**Step 1:** Create `table-skeleton.tsx` — a reusable skeleton matching DataTable layout (header row + N body rows).

**Step 2:** Create `form-skeleton.tsx` — a reusable skeleton matching entry form layout (field labels + input rectangles).

**Step 3:** Replace "Loading..." fallbacks in route `pendingComponent` props with appropriate skeleton components.

---

## Phase 3: Polish & Documentation (P2)

### Task 9: Deployment Runbook & Operations Guide

No deployment documentation exists.

**Files:**
- Create: `docs/deployment-runbook.md` (started in Task 2, expand here)
- Create: `docs/operations-guide.md`

**Step 1:** `deployment-runbook.md` should cover:
- Prerequisites (Cloudflare account, Wrangler CLI, Bun)
- Resource provisioning (D1, KV, R2, Queues, DO, Vectorize)
- Secret management (all env vars with descriptions and required/optional)
- Migration execution
- Deployment commands for each environment
- Rollback procedures
- DNS/custom domain setup

**Step 2:** `operations-guide.md` should cover:
- Health check monitoring (`GET /api/health`)
- Common error codes and troubleshooting
- D1 backup strategy (Cloudflare D1 time-travel or manual export)
- Rate limit tuning
- Cache invalidation procedures
- Webhook delivery monitoring

---

### Task 10: Plugin Enable/Disable UI

Plugin admin panel is read-only. Add enable/disable capability.

**Files:**
- Modify: `apps/admin/src/features/plugins/plugins-panel.tsx`
- Modify: `apps/api/src/plugins/plugins.controller.ts`
- Modify: `apps/api/src/plugins/plugin-registry.ts`

**Step 1:** Add `PATCH /api/admin/plugins/:pluginName` endpoint to toggle `enabled` state.

**Step 2:** Store plugin enabled state in D1 (create `plugin_settings` table or use KV).

**Step 3:** Add toggle switch to plugin panel UI.

**Step 4:** Write tests for enable/disable API and UI.

---

### Task 11: Dashboard Landing Page

Dashboard is just a tenant list. Add a proper landing page with useful information.

**Files:**
- Create: `apps/admin/src/features/dashboard/dashboard-page.tsx`
- Modify: `apps/admin/src/routes/_authenticated/index.tsx`

**Step 1:** Create dashboard page showing:
- Tenant cards (existing)
- Quick stats per tenant (collection count, entry count — from existing APIs)
- System health status (from `/api/health`)
- Recent activity (from changelog entries — existing API)

**Step 2:** Wire up as the authenticated index route.

---

## Execution Priority

| Phase | Tasks | Effort | Impact |
|-------|-------|--------|--------|
| P0 (Critical) | Tasks 1-4 | ~4h | Unblocks deployment |
| P1 (Important) | Tasks 5-8 | ~6h | Content editor UX + operational readiness |
| P2 (Polish) | Tasks 9-11 | ~4h | Documentation + DX improvements |

**Total estimated tasks: 11**
**Recommended order: 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11**

Tasks 1-4 are the minimum for a production deployment. Tasks 5-8 should follow immediately. Tasks 9-11 can be done post-launch.
