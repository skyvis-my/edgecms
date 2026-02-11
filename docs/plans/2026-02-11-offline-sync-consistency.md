# Offline Sync Consistency Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make offline sync the single communication path for all admin frontend mutations, fix backend changelog gaps, and simplify the sync infrastructure.

**Architecture:** Unify 3 mutation queues into 1 command queue. Add collection CRUD and version rollback to the backend changelog. Consolidate duplicate user hooks. Remove dead code.

**Tech Stack:** ElysiaJS, Drizzle ORM, Dexie, TanStack Query, Zustand, ArkType v2

---

## Task 1: Add changelog writes to collections service (backend)

Collection CRUD bypasses the command engine and writes no changelog entries. Sync clients never learn about schema changes.

**Files:**
- Modify: `apps/api/src/collections/collections.service.ts`
- Modify: `apps/api/src/commands/commands.repository.ts`
- Test: `apps/api/src/collections/collections.service.test.ts`

**Approach:** Rather than adding new command types (which would require schema changes and frontend rewiring), have the collections service write changelog entries directly after successful mutations. This is the simplest path — the `commandsRepository.insertChangeLogEntries` method already accepts raw audit entries.

**Step 1: Write the failing test**

In `apps/api/src/collections/collections.service.test.ts`, add a test verifying that creating a collection writes a changelog entry:

```typescript
it('writes a changelog entry when a collection is created', async () => {
  const result = await collectionsService.create(mockDb, {
    name: 'Blog Posts',
    slug: 'blog-posts',
    fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
  }, 'tenant-123')

  expect(result.success).toBe(true)

  // Verify changelog was written
  const changeLogEntries = await mockDb.select().from(changeLog).all()
  expect(changeLogEntries).toHaveLength(1)
  expect(changeLogEntries[0]).toMatchObject({
    entityType: 'collection',
    changeType: 'create',
    tenantScope: 'tenant-123',
  })
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun run vitest run src/collections/collections.service.test.ts --reporter verbose`
Expected: FAIL — no changelog entry written

**Step 3: Implement changelog writes in collections service**

Add a helper to `apps/api/src/collections/collections.service.ts` that writes changelog entries after create/update/delete:

```typescript
import { commandsRepository } from '@/commands/commands.repository'

async function writeCollectionChangeLog(
  db: Database,
  entityId: string,
  changeType: 'create' | 'update' | 'delete',
  tenantScope: string | null,
  payload: Record<string, unknown> | null
): Promise<void> {
  await commandsRepository.insertChangeLogEntries({
    db,
    commandId: null,
    entries: [{
      entityType: 'collection',
      entityId,
      action: changeType,
      changes: payload,
    }],
    tenantScope,
    timestamp: new Date().toISOString(),
  })
}
```

Call this from `create()`, `update()`, and `deleteById()` after the successful DB operation.

Note: `insertChangeLogEntries` currently requires a non-null `commandId` (FK reference to `processedCommands`). The `changeLog.commandId` column is already nullable in the schema (`references(() => processedCommands.id, { onDelete: 'set null' })`), so passing `null` is valid at the DB level. Update the repository method signature to accept `string | null` for `commandId`.

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun run vitest run src/collections/collections.service.test.ts --reporter verbose`
Expected: PASS

**Step 5: Add tests for update and delete changelog entries**

Add similar tests for `update()` and `deleteById()` writing changelog entries.

**Step 6: Run all collection tests**

Run: `cd apps/api && bun run vitest run src/collections/ --reporter verbose`
Expected: All PASS

**Step 7: Commit**

```bash
git add apps/api/src/collections/collections.service.ts apps/api/src/commands/commands.repository.ts apps/api/src/collections/collections.service.test.ts
git commit -m "feat(api): add changelog entries for collection CRUD operations"
```

---

## Task 2: Add changelog write to version rollback (backend)

Version rollback mutates entry data but writes no changelog entry. Sync clients miss rollbacks.

**Files:**
- Modify: `apps/api/src/versioning/versioning.service.ts`
- Test: `apps/api/src/versioning/versioning.service.test.ts`

**Approach:** After a successful rollback in `versioningService.rollback()`, write a changelog entry with `entityType: 'entry'`, `changeType: 'update'`, and the rolled-back data as payload. This makes the rollback visible to sync pull.

**Step 1: Write the failing test**

```typescript
it('writes a changelog entry when an entry is rolled back', async () => {
  // Setup: create entry + version
  // Act: rollback
  const result = await versioningService.rollback(mockDb, entryId, versionId, userId)
  expect(result.success).toBe(true)

  const changeLogEntries = await mockDb.select().from(changeLog).all()
  const rollbackEntry = changeLogEntries.find(
    (e) => e.entityType === 'entry' && e.entityId === entryId
  )
  expect(rollbackEntry).toBeDefined()
  expect(rollbackEntry?.changeType).toBe('update')
})
```

**Step 2: Run test to verify it fails**

Run: `cd apps/api && bun run vitest run src/versioning/versioning.service.test.ts --reporter verbose`

**Step 3: Add changelog write to rollback method**

In `apps/api/src/versioning/versioning.service.ts:182-239`, after the successful entry update (line 223), add:

```typescript
import { commandsRepository } from '@/commands/commands.repository'

// After line 223 (after updateEntry succeeds):
await commandsRepository.insertChangeLogEntries({
  db,
  commandId: null,
  entries: [{
    entityType: 'entry',
    entityId: entryId,
    action: 'update',
    changes: {
      ...updated,
      _rollbackFromVersion: versionId,
    },
  }],
  tenantScope: null, // Versioning controller should pass tenantScope
  timestamp: now,
})
```

Also update the `rollback` method signature to accept an optional `tenantScope` parameter, and update the controller to pass it.

**Step 4: Run test to verify it passes**

Run: `cd apps/api && bun run vitest run src/versioning/versioning.service.test.ts --reporter verbose`

**Step 5: Commit**

```bash
git add apps/api/src/versioning/versioning.service.ts apps/api/src/versioning/versioning.controller.ts apps/api/src/versioning/versioning.service.test.ts
git commit -m "feat(api): add changelog entry for version rollbacks"
```

---

## Task 3: Consolidate users feature — delete duplicate hooks (frontend)

`apps/admin/src/features/users/api.ts` has 3 mutation hooks (`useInviteUser`, `useUpdateTenantUserRole`, `useRemoveTenantUser`) that duplicate functionality in `apps/admin/src/features/tenants/api.ts` (`useAddTenantUser`, `useRemoveTenantUser`) but without offline support.

Three component files make direct `edenPost`/`edenPut`/`edenDelete` calls instead of using hooks.

**Files:**
- Modify: `apps/admin/src/features/users/api.ts` — remove mutation hooks, keep `useUsers` query
- Modify: `apps/admin/src/features/users/components/users-invite-dialog.tsx` — use `useAddTenantUser` from tenants/api
- Modify: `apps/admin/src/features/users/components/users-action-dialog.tsx` — use tenant hooks
- Modify: `apps/admin/src/features/users/components/users-delete-dialog.tsx` — use `useRemoveTenantUser` from tenants/api

**Step 1: Update users-invite-dialog.tsx**

Replace the direct `edenPost` call at line 68 with `useAddTenantUser()`:

```typescript
// Remove: import { edenPost } from '@/lib/eden-client'
// Add:
import { useAddTenantUser } from '@/features/tenants/api'

// Inside component:
const addUser = useAddTenantUser()

const onSubmit = async (values: UserInviteForm) => {
  if (!tenantSlug) {
    toast.error('Invites are only available in tenant context')
    return
  }

  try {
    await addUser.mutateAsync({
      slug: tenantSlug,
      input: { userId: values.email, role: values.role },
    })
    toast.success(`Invited ${values.email}`)
  } catch {
    toast.error('Failed to invite user')
    return
  }
  form.reset()
  onOpenChange(false)
}
```

Remove the `isSubmittingInvite` state — use `addUser.isPending` instead.

**Step 2: Update users-action-dialog.tsx**

Replace the direct `edenPut` call at line 144. Since this dialog only does edit (role update), and `tenants/api.ts` doesn't have a dedicated "update role" hook with `useOfflineMutation`, we have two options:

Option A (simple): Add a `useUpdateTenantUserRole` hook to `tenants/api.ts` using `useOfflineMutation`.
Option B (minimal): Use the existing `useRemoveTenantUser` + `useAddTenantUser` pattern.

Go with Option A — add a new `useUpdateTenantUserRole` hook to `tenants/api.ts`:

```typescript
const updateTenantUserRoleDescriptor: OfflineMutationDescriptor<{
  slug: string
  userId: string
  role: TenantUserRole
}> = {
  method: 'PUT',
  path: ({ slug, userId }) => `/admin/tenants/${slug}/users/${userId}`,
  body: ({ role }) => ({ role }),
}

export function useUpdateTenantUserRole() {
  return useOfflineMutation<
    TenantUser,
    { slug: string; userId: string; role: TenantUserRole },
    { previousDetail: TenantDetail | null; slug: string }
  >({
    descriptor: updateTenantUserRoleDescriptor,
    runOnline: ({ slug, userId, role }) =>
      edenPut<TenantUser>(`/admin/tenants/${slug}/users/${userId}`, { role }),
    buildOfflineResult: (_queryClient, { userId, role }) => ({
      id: userId,
      email: '',
      name: '',
      role,
    }),
    onMutateOptimistic: async (queryClient, { slug, userId, role }) => {
      const previousDetail = await snapshotDetailQuery<TenantDetail>(
        queryClient,
        tenantKeys.detail(slug)
      )
      patchDetail(queryClient, tenantKeys.detail(slug), (detail: TenantDetail) => ({
        ...detail,
        users: detail.users.map((u) => (u.id === userId ? { ...u, role } : u)),
      }))
      return { previousDetail, slug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.slug && context.previousDetail) {
        restoreQuerySnapshot(queryClient, tenantKeys.detail(context.slug), context.previousDetail)
      }
    },
    onMutationSuccess: (queryClient, _data, variables) => {
      queryClient.invalidateQueries({ queryKey: tenantKeys.detail(variables.slug) })
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
  })
}
```

Then update `users-action-dialog.tsx` to use it.

**Step 3: Update users-delete-dialog.tsx**

Replace the direct `edenDelete` call at line 38 with `useRemoveTenantUser()`:

```typescript
// Remove: import { edenDelete } from '@/lib/eden-client'
// Add:
import { useRemoveTenantUser } from '@/features/tenants/api'

// Inside component:
const removeTenantUser = useRemoveTenantUser()

const handleDelete = async () => {
  if (value.trim() !== currentRow.username) return
  if (!tenantSlug) {
    toast.error('Delete is only available in tenant context')
    return
  }

  try {
    await removeTenantUser.mutateAsync({ slug: tenantSlug, userId: currentRow.id })
    toast.success('User removed from tenant')
  } catch {
    toast.error('Failed to remove user')
    return
  }
  onOpenChange(false)
}
```

Remove `isDeleting` state — use `removeTenantUser.isPending` instead.

**Step 4: Clean up users/api.ts**

Remove the 3 mutation hooks (`useInviteUser`, `useUpdateTenantUserRole`, `useRemoveTenantUser`). Keep only `useUsers` and `usersKeys`.

**Step 5: Run lint and typecheck**

Run: `bun run lint && bun run typecheck`

**Step 6: Commit**

```bash
git add apps/admin/src/features/users/ apps/admin/src/features/tenants/api.ts
git commit -m "refactor(admin): consolidate user hooks to use offline-aware tenant API"
```

---

## Task 4: Add offline mutation support to asset hooks (frontend)

Asset mutation hooks (`useUploadAsset`, `useUpdateAssetFilename`, `useDeleteAssets`) use direct `useMutation` with no offline support.

**Files:**
- Modify: `apps/admin/src/features/assets/api.ts`

**Approach:** Upload is inherently online-only (binary payload). Rename and delete CAN be queued. Convert rename and delete to `useOfflineMutation`.

**Step 1: Add offline mutation descriptors and convert rename/delete**

```typescript
import type { OfflineMutationDescriptor } from '@/features/sync/offline-mutation-descriptors'
import { useOfflineMutation } from '@/features/sync/use-offline-mutation'

const updateAssetFilenameDescriptor: OfflineMutationDescriptor<{
  id: string
  filename: string
}> = {
  method: 'PUT',
  path: ({ id }) => `/admin/assets/${id}`,
  body: ({ filename }) => ({ filename }),
}

const deleteAssetsDescriptor: OfflineMutationDescriptor<string[]> = {
  method: 'POST',
  path: () => '/admin/assets/delete',
  body: (ids) => ({ ids }),
}

export function useUpdateAssetFilename() {
  return useOfflineMutation<Asset, { id: string; filename: string }>({
    descriptor: updateAssetFilenameDescriptor,
    runOnline: ({ id, filename }) => edenPut<Asset>(`/admin/assets/${id}`, { filename }),
    buildOfflineResult: (_queryClient, { id, filename }) => ({
      id,
      filename,
      mimeType: '',
      size: 0,
      variants: [],
    }),
    onMutationSuccess: (queryClient, updated) => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
      queryClient.invalidateQueries({ queryKey: assetsKeys.detail(updated.id) })
    },
  })
}

export function useDeleteAssets() {
  return useOfflineMutation<{ deletedIds: string[] }, string[]>({
    descriptor: deleteAssetsDescriptor,
    runOnline: (ids) => edenPost<{ deletedIds: string[] }>('/admin/assets/delete', { ids }),
    buildOfflineResult: (_queryClient, ids) => ({ deletedIds: ids }),
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}
```

Keep `useUploadAsset` as-is (online-only mutation).

**Step 2: Run lint and typecheck**

Run: `bun run lint && bun run typecheck`

**Step 3: Commit**

```bash
git add apps/admin/src/features/assets/api.ts
git commit -m "feat(admin): add offline mutation support to asset rename and delete"
```

---

## Task 5: Remove HTTP mutation queue — unify into command queue (frontend)

The HTTP mutation queue (`offline-http-queue.ts`, `use-offline-mutation.ts`, `offline-mutation-descriptors.ts`) is a separate offline path that replays raw HTTP calls. This creates duplication with the command queue. Unify them.

**Files:**
- Modify: `apps/admin/src/features/sync/offline-http-queue.ts` — add `commandId: null` field
- Modify: `apps/admin/src/features/sync/use-offline-mutation.ts` — queue to `commandQueue` instead of `httpMutationQueue`
- Modify: `apps/admin/src/features/sync/sync-engine.ts` — process HTTP mutations from `commandQueue`
- Modify: `apps/admin/src/features/sync/local-db.ts` — mark `httpMutationQueue` for removal
- Delete: `apps/admin/src/features/sync/offline-mutation-descriptors.ts`
- Update tests: All test files that mock `offline-http-queue`

**Approach:** Rather than deleting everything at once (high risk), change `use-offline-mutation.ts` to enqueue into the `commandQueue` table with a special command type `httpMutation`. Then update the sync engine to recognize `httpMutation` commands and replay them as raw HTTP calls instead of posting to `/admin/sync/push`.

**Step 1: Add `httpMutation` command type handling to sync engine**

In `apps/admin/src/features/sync/sync-engine.ts`, modify `pushPendingCommands` to detect `httpMutation` type commands and handle them via direct HTTP replay instead of pushing to `/admin/sync/push`.

**Step 2: Modify `use-offline-mutation.ts` to queue to commandQueue**

Instead of calling `enqueueOfflineHttpMutation` (which writes to `httpMutationQueue`), write a command envelope to `commandQueue`:

```typescript
await db.commandQueue.add({
  envelope: {
    type: 'httpMutation',
    payload: {
      method: request.method,
      path: request.path,
      body: request.body,
    },
    actor: { userId: 'local', source: 'admin' },
    timestamp: new Date().toISOString(),
  },
  tenantSlug: getCurrentTenantSlug(),
  status: 'pending',
  createdAt: new Date().toISOString(),
})
```

**Step 3: Remove processPendingHttpMutations from sync engine**

Remove the `await processPendingHttpMutations()` call from `sync()`. HTTP mutations now flow through the command queue.

**Step 4: Inline descriptor logic into use-offline-mutation**

Remove the `offline-mutation-descriptors.ts` import. The `buildOfflineMutationRequest` logic is trivial — inline it.

**Step 5: Remove httpMutationQueue from local-db.ts**

Keep the Dexie version number but remove the `httpMutationQueue` table reference. Note: Dexie version upgrades with removed tables need careful handling — set the table to `null` in the next version.

**Step 6: Update test mocks**

Update all test files that mock `@/features/sync/offline-http-queue` to mock the new path.

**Step 7: Run all sync and feature tests**

Run: `cd apps/admin && bun run vitest run src/features/sync/ --reporter verbose`
Run: `cd apps/admin && bun run vitest run src/features/ --reporter verbose`

**Step 8: Run lint and typecheck**

Run: `bun run lint && bun run typecheck`

**Step 9: Commit**

```bash
git add apps/admin/src/features/sync/ apps/admin/src/features/collections/ apps/admin/src/features/webhooks/ apps/admin/src/features/tenants/ apps/admin/src/features/versioning/ apps/admin/src/features/commands/
git commit -m "refactor(admin): unify HTTP mutation queue into command queue"
```

---

## Task 6: Clean up dead code and unused exports (frontend)

**Files:**
- Modify: `apps/admin/src/features/sync/queue-command.ts` — remove unused `queueCommands` batch export
- Delete: `apps/admin/src/features/sync/offline-mutation-descriptors.ts` (if not already done in Task 5)
- Modify: `apps/admin/src/features/sync/sync-store.ts` — add httpMutationQueue count to `refreshCounts` if needed

**Step 1: Remove `queueCommands` from queue-command.ts**

The batch `queueCommands` function (lines 61-85) is only used in its own test file, never in production code. Remove it and its test.

**Step 2: Run lint to catch any remaining unused imports**

Run: `bun run lint`

**Step 3: Commit**

```bash
git add apps/admin/src/features/sync/
git commit -m "chore(admin): remove dead code from sync infrastructure"
```

---

## Execution Order

Tasks 1-4 are independent and can run in parallel.
Task 5 depends on Task 4 (assets must use `useOfflineMutation` before we can unify queues).
Task 6 is cleanup after Task 5.

```
Task 1 (backend: collections changelog) ─┐
Task 2 (backend: rollback changelog)     ─┤
Task 3 (frontend: users consolidation)   ─┼─→ Task 5 (unify queues) → Task 6 (cleanup)
Task 4 (frontend: assets offline)        ─┘
```
