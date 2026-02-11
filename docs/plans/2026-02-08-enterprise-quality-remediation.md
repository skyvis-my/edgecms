# Enterprise Quality Remediation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Clear all remaining quality-gate failures and close backend policy/test gaps so `bun run check:all` is green and policy behavior is explicit.

**Architecture:** First, stabilize test isolation in Admin so suite-level module mocks do not leak across files. Next, realign outdated tests with current hook/API contracts and UI copy. Then harden webhook scope resolution to fail-closed on malformed scope metadata and restore missing bootstrap/auth coverage in API.

**Tech Stack:** Bun test runner, React Testing Library, TanStack Query/Router, ElysiaJS, TypeScript, Cloudflare Queue webhook pipeline.

### Task 1: Fix Entries Test Contract Drift

**Files:**
- Modify: `apps/admin/src/features/entries/entries.test.tsx`
- Modify: `apps/admin/src/features/entries/entry-create.test.tsx`
- Modify: `apps/admin/src/features/entries/entry-edit.test.tsx`

**Step 1: Write/adjust failing assertions to current behavior**

```ts
// Use current hooks in mocks
vi.mock('@/features/collections/api/collections-api', () => ({
  useCollectionByIdentifier: vi.fn(),
}))
vi.mock('./api/entries-api', () => ({
  useEntries: vi.fn(),
  useEntryByIdentifier: vi.fn(),
}))
```

**Step 2: Update router mocks to include tenant params and preserve unmocked exports**

```ts
vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')
  return {
    ...actual,
    useParams: vi.fn().mockReturnValue({ tenantSlug: 'tenant-a', collectionId: 'test-collection-id' }),
  }
})
```

**Step 3: Update outdated expectations**
- `Back to Collections` -> `Back to Content Manager`
- `Create Entry` -> `Create new entry`
- include `collectionSlug` in `useEntries` call expectation

**Step 4: Run targeted tests**
- Run: `bun test apps/admin/src/features/entries/entries.test.tsx`
- Run: `bun test apps/admin/src/features/entries/entry-create.test.tsx`
- Run: `bun test apps/admin/src/features/entries/entry-edit.test.tsx`
- Expected: PASS

**Step 5: Commit**

```bash
git add apps/admin/src/features/entries/entries.test.tsx apps/admin/src/features/entries/entry-create.test.tsx apps/admin/src/features/entries/entry-edit.test.tsx
git commit -m "test(admin): align entries tests with identifier hooks and current UI copy"
```

### Task 2: Eliminate Cross-File Mock Leakage

**Files:**
- Modify: `apps/admin/src/features/entries/entry-create.test.tsx`
- Modify: `apps/admin/src/features/entries/entry-edit.test.tsx`
- Modify: `apps/admin/src/features/assets/asset-picker.test.tsx`
- Modify: `apps/admin/src/features/entries/components/entry-form.layout.test.tsx`

**Step 1: Contain module mocks used only for specific tests**
- Move shared-component mocks (`@/features/assets/asset-picker`, `./components/entry-form`) into test-local setup (`beforeEach` + dynamic import) so they do not leak into other files.

**Step 2: Add module reset hygiene in affected files**

```ts
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.resetModules()
})
```

**Step 3: Verify the previously contaminated tests together**
- Run: `bun test apps/admin/src/features/entries/entry-create.test.tsx apps/admin/src/features/entries/entry-edit.test.tsx apps/admin/src/features/assets/asset-picker.test.tsx apps/admin/src/features/entries/components/entry-form.layout.test.tsx`
- Expected: PASS without order dependence

**Step 4: Commit**

```bash
git add apps/admin/src/features/entries/entry-create.test.tsx apps/admin/src/features/entries/entry-edit.test.tsx apps/admin/src/features/assets/asset-picker.test.tsx apps/admin/src/features/entries/components/entry-form.layout.test.tsx
git commit -m "test(admin): isolate module mocks to prevent cross-file contamination"
```

### Task 3: Enforce Fail-Closed Webhook Scope Resolution

**Files:**
- Modify: `apps/api/src/webhooks/queue-producer.ts`
- Modify: `apps/api/src/webhooks/queue-consumer.ts`
- Modify: `apps/api/src/tests/webhooks/queue-producer.test.ts`
- Modify: `apps/api/src/tests/webhooks/queue-consumer.test.ts`

**Step 1: Change scope resolver contract to return invalid state**

```ts
export function resolveEventTenantScope(event: WebhookEvent): string | 'global' | null {
  const syncChannel = metadata?.syncChannel?.trim()
  if (!syncChannel) return null
  return syncChannel === 'global' ? 'global' : syncChannel
}
```

**Step 2: Drop malformed-scope events at producer and consumer**
- Producer: do not enqueue when resolver returns `null`; log structured warning.
- Consumer: ack+drop when resolver returns `null`; log structured warning.

**Step 3: Add explicit tests for malformed scope**
- `missing metadata.syncChannel` -> zero deliveries.
- `blank metadata.syncChannel` -> zero deliveries.

**Step 4: Run webhook tests**
- Run: `bun test apps/api/src/tests/webhooks/queue-producer.test.ts apps/api/src/tests/webhooks/queue-consumer.test.ts`
- Expected: PASS

**Step 5: Commit**

```bash
git add apps/api/src/webhooks/queue-producer.ts apps/api/src/webhooks/queue-consumer.ts apps/api/src/tests/webhooks/queue-producer.test.ts apps/api/src/tests/webhooks/queue-consumer.test.ts
git commit -m "fix(api): fail closed on malformed webhook tenant scope"
```

### Task 4: Restore Bootstrap Status Endpoint Coverage

**Files:**
- Create: `apps/api/src/tests/bootstrap/bootstrap-status.test.ts`
- (Alternative) Modify: `apps/api/src/tests/main.test.ts`

**Step 1: Add test for empty user table**

```ts
expect(body).toEqual({ needsOnboarding: true, userCount: 0 })
```

**Step 2: Add test for existing users**

```ts
expect(body).toEqual({ needsOnboarding: false, userCount: 3 })
```

**Step 3: Add fail-safe test on repository/DB error**

```ts
expect(body).toEqual({ needsOnboarding: true, userCount: 0 })
```

**Step 4: Run bootstrap tests**
- Run: `bun test apps/api/src/tests/bootstrap/bootstrap-status.test.ts`
- Expected: PASS

**Step 5: Commit**

```bash
git add apps/api/src/tests/bootstrap/bootstrap-status.test.ts
git commit -m "test(api): restore bootstrap status behavior coverage"
```

### Task 5: Rebuild Users Authorization Matrix Coverage

**Files:**
- Modify: `apps/api/src/tests/auth/authorization.test.ts`
- Modify: `apps/api/src/tests/users/users.controller.test.ts`

**Step 1: Add global users route policy tests**
- `/api/admin/users` GET:
- `admin` -> allowed
- `editor` -> forbidden
- missing actor -> unauthorized

**Step 2: Add tenant users route policy tests**
- `/api/tenants/:slug/api/admin/users` GET:
- `owner/admin` -> allowed
- `member/viewer` -> forbidden

**Step 3: Add controller tenant-context forwarding test**
- Validate `usersService.findAdminUsers` receives `tenantId` when tenant context exists.

**Step 4: Run auth/users tests**
- Run: `bun test apps/api/src/tests/auth/authorization.test.ts apps/api/src/tests/users/users.controller.test.ts`
- Expected: PASS

**Step 5: Commit**

```bash
git add apps/api/src/tests/auth/authorization.test.ts apps/api/src/tests/users/users.controller.test.ts
git commit -m "test(api): expand admin users authorization matrix coverage"
```

### Task 6: Full Verification and Final Integration Commit

**Files:**
- Modify: none (verification task)

**Step 1: Verify admin suite in workspace mode**
- Run: `bun run --filter edgecms-admin test`
- Expected: PASS

**Step 2: Verify API suite**
- Run: `bun run --filter edgecms-api test`
- Expected: PASS

**Step 3: Verify full gate**
- Run: `bun run check:all`
- Expected: PASS (merge markers, types, tests, lint)

**Step 4: Final commit**

```bash
git add -A
git commit -m "chore: close enterprise quality gaps and stabilize test suite"
```
