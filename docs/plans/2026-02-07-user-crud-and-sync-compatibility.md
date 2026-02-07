# User CRUD And Sync Compatibility Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement complete Admin User CRUD (list, create, update, delete) with role-aware authorization, full test coverage, and explicit behavior for offline mode.

**Architecture:** Add dedicated REST endpoints in the existing `/api/admin/users` controller and wire frontend mutations with React Query. Keep user CRUD online-first initially (no command-queue integration) because the current sync protocol is command-driven for content entities only. Optionally extend the sync protocol with user command types in a follow-up phase.

**Tech Stack:** Elysia, Drizzle ORM, Better Auth integration, React, TanStack Query, Zod, Vitest.

## Scope Decision

- **Baseline (required):** User CRUD works when online; user list refreshes immediately after mutations.
- **Offline behavior (required):** User create/update/delete actions fail fast with clear UI messaging while offline.
- **Sync module compatibility (current):** Not compatible for user CRUD queueing out of the box.
- **Optional follow-up:** Add user command types to the existing sync engine if true offline user CRUD is required.

### Task 1: Define User CRUD API contracts

**Files:**
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/api/src/users/users.controller.ts`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/api/src/shared/schemas/index.ts`
- Create/Modify (if needed): `/Users/nanfengcheong/Projects/edgecms/apps/api/src/shared/schemas/user.ts`
- Test: `/Users/nanfengcheong/Projects/edgecms/apps/api/src/users/users.controller.test.ts`

**Step 1: Write failing API tests for create/update/delete**

- Add tests for:
- `POST /api/admin/users` creates a user with required fields.
- `PUT /api/admin/users/:id` updates profile fields/role.
- `DELETE /api/admin/users/:id` removes/deactivates a user.
- Authorization failures for non-admin contexts.

**Step 2: Run tests to verify failure**

Run: `bun test apps/api/src/users/users.controller.test.ts`
Expected: FAIL for missing handlers/routes.

**Step 3: Implement minimal endpoint schemas and handlers**

- Add request body validation via Elysia `t.Object(...)`.
- Reuse existing auth checks already used by `GET /`.
- Return consistent envelope `{ success: true, data }` / `{ success: false, error }`.

**Step 4: Run tests to verify pass**

Run: `bun test apps/api/src/users/users.controller.test.ts`
Expected: PASS for all user controller cases.

**Step 5: Commit**

Run:
```bash
git add apps/api/src/users/users.controller.ts apps/api/src/users/users.controller.test.ts apps/api/src/shared/schemas
git commit -m "feat(api): add admin user create update delete endpoints"
```

### Task 2: Implement persistence and invariants in API layer

**Files:**
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/api/src/users/users.controller.ts`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/api/src/database/schema/auth.schema.ts` (only if required by missing columns/constraints)
- Test: `/Users/nanfengcheong/Projects/edgecms/apps/api/src/users/users.controller.test.ts`

**Step 1: Write failing tests for invariants**

- Duplicate email rejected.
- Invalid role rejected.
- Self-delete blocked (if policy requires).
- Superadmin role mutation restricted (if policy requires).

**Step 2: Run targeted tests**

Run: `bun test apps/api/src/users/users.controller.test.ts -t "invariant|duplicate|role|delete"`
Expected: FAIL before logic.

**Step 3: Implement minimal invariant checks**

- Normalize email for uniqueness checks.
- Validate role transitions with current actor privileges.
- Add explicit error codes/messages for each policy failure.

**Step 4: Re-run tests**

Run: `bun test apps/api/src/users/users.controller.test.ts`
Expected: PASS.

**Step 5: Commit**

Run:
```bash
git add apps/api/src/users/users.controller.ts apps/api/src/users/users.controller.test.ts
git commit -m "feat(api): enforce user CRUD validation and role invariants"
```

### Task 3: Add frontend user mutations and cache invalidation

**Files:**
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/api.ts`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-action-dialog.tsx`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-delete-dialog.tsx`
- Test: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-action-dialog.test.tsx`
- Test: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/index.test.tsx` (or closest users feature test file)

**Step 1: Write failing frontend tests**

- Submitting Add dialog calls create mutation.
- Submitting Edit dialog calls update mutation.
- Deleting user calls delete mutation.
- On success, invalidates `usersKeys.all` and closes dialog.

**Step 2: Run tests to confirm fail**

Run: `bun test apps/admin/src/features/users/components/users-action-dialog.test.tsx`
Expected: FAIL because submit currently only shows toast.

**Step 3: Implement mutations**

- Add `useCreateUser`, `useUpdateUser`, `useDeleteUser` in users API module.
- Replace `showSubmittedData(values)` submit behavior with actual mutation calls.
- Keep optimistic UI minimal; rely on refetch/invalidation first.
- Keep form validation logic intact.

**Step 4: Run frontend tests**

Run:
```bash
bun test apps/admin/src/features/users/components/users-action-dialog.test.tsx
bun test apps/admin/src/features/users
```
Expected: PASS.

**Step 5: Commit**

Run:
```bash
git add apps/admin/src/features/users/api.ts apps/admin/src/features/users/components/users-action-dialog.tsx apps/admin/src/features/users/components/users-delete-dialog.tsx apps/admin/src/features/users
git commit -m "feat(admin): wire user dialogs to CRUD API mutations"
```

### Task 4: Fix users dialog open/close control bug

**Files:**
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-dialogs.tsx`
- Test: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-action-dialog.test.tsx`

**Step 1: Write failing test**

- Assert `onOpenChange(false)` actually closes the active dialog state.

**Step 2: Run test**

Run: `bun test apps/admin/src/features/users/components/users-action-dialog.test.tsx`
Expected: FAIL with current callback wiring.

**Step 3: Implement minimal fix**

- Pass boolean state through `onOpenChange`.
- Map `true` => current dialog key, `false` => `null`.

**Step 4: Re-run tests**

Run: `bun test apps/admin/src/features/users/components/users-action-dialog.test.tsx`
Expected: PASS.

**Step 5: Commit**

Run:
```bash
git add apps/admin/src/features/users/components/users-dialogs.tsx apps/admin/src/features/users/components/users-action-dialog.test.tsx
git commit -m "fix(admin): correct users dialog open state handling"
```

### Task 5: Define and implement offline behavior for user CRUD (baseline)

**Files:**
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/api.ts`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-action-dialog.tsx`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/components/users-delete-dialog.tsx`
- Test: `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/users/*.test.tsx`

**Step 1: Write failing tests for offline mode**

- Mock offline (`navigator.onLine = false` or fetch/network error).
- Assert create/update/delete shows explicit offline error message.
- Assert no command is added to sync queue for user actions.

**Step 2: Run tests**

Run: `bun test apps/admin/src/features/users`
Expected: FAIL before behavior is implemented.

**Step 3: Implement baseline offline handling**

- Guard user mutation calls when offline and show deterministic message:
- “User management actions require connection and are not queued offline.”
- Avoid calling `queueCommand` for user actions in baseline.

**Step 4: Re-run tests**

Run: `bun test apps/admin/src/features/users`
Expected: PASS.

**Step 5: Commit**

Run:
```bash
git add apps/admin/src/features/users
git commit -m "feat(admin): explicit offline behavior for user CRUD actions"
```

### Task 6: End-to-end verification and docs

**Files:**
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/admin/README.md`
- Modify: `/Users/nanfengcheong/Projects/edgecms/apps/api/README.md` (if present) or project docs
- Create: `/Users/nanfengcheong/Projects/edgecms/docs/reviews/user-crud-validation.md` (optional verification report)

**Step 1: Run full targeted test suite**

Run:
```bash
bun test apps/api/src/users
bun test apps/admin/src/features/users
```
Expected: PASS.

**Step 2: Run broader sanity tests**

Run:
```bash
bun test apps/admin/src/features/sync
bun test apps/api/src/sync
```
Expected: PASS (no regressions in existing sync flows).

**Step 3: Document behavior**

- Document online-only user mutations in baseline.
- Document future path for offline user command sync extension.

**Step 4: Commit**

Run:
```bash
git add apps/admin/README.md docs
git commit -m "docs: describe user CRUD behavior and offline sync limitations"
```

## Optional Phase B: True offline user CRUD sync (protocol extension)

Only execute if product requirements explicitly demand offline user create/update/delete:

- Extend command contracts with `createUser`, `updateUser`, `deleteUser` types:
- `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/commands/command-builder.ts`
- `/Users/nanfengcheong/Projects/edgecms/apps/api/src/shared/schemas/commands.ts`
- `/Users/nanfengcheong/Projects/edgecms/apps/api/src/commands/engine.ts`
- Add new handlers:
- `/Users/nanfengcheong/Projects/edgecms/apps/api/src/commands/handlers/user-handlers.ts`
- Extend sync apply logic for `entityType: 'user'` in:
- `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/sync/sync-engine.ts`
- Add Dexie local user table and projection:
- `/Users/nanfengcheong/Projects/edgecms/apps/admin/src/features/sync/local-db.ts`

This is a larger architecture change and should be tracked as a separate plan/epic.
