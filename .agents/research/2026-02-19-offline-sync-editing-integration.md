# Research: Offline Sync Editing Integration

**Date:** 2026-02-19
**Backend:** inline
**Scope:** Admin entry editing mutation path, offline queue/sync push path, API sync push/pull handling, and audit/change-log contract compatibility for edit updates.

## Summary
Entry editing in the admin app routes through the command system and falls back to local queueing on retryable/network failures, then sync push replays queued commands. API sync push executes commands and records sync events. A contract gap existed for entry updates: audit change payloads only included changed fields while pull consumers require full entry rows for upsert-style local application.

## Key Files
| File | Purpose |
|------|---------|
| `apps/admin/src/features/entries/api/entries-api.ts` | Entry edit hooks send `updateEntry` command via `useExecuteCommand`. |
| `apps/admin/src/features/commands/use-execute-command.ts` | Offline fallback queues command and triggers sync. |
| `apps/admin/src/features/sync/queue-command.ts` | Persists command queue entries (tenant-aware) in Dexie. |
| `apps/admin/src/features/sync/sync-engine.ts` | Pushes queued commands to `/admin/sync/push`; pulls and applies change log payloads to local tables. |
| `apps/api/src/sync/sync.controller.ts` | Sync pull/stream/push API endpoints. |
| `apps/api/src/sync/sync.service.ts` | Sequential sync command execution, conflict mapping, pull payload shaping. |
| `apps/api/src/commands/handlers/entry-handlers.ts` | Entry command handlers and audit entries used for change log records. |
| `apps/api/src/commands/engine.ts` | Converts handler audit entries into `change_log` records and emits sync events. |

## Findings
- Admin edit path uses command execution, not direct REST update: `useUpdateEntry` builds `updateEntry` command and executes via `useExecuteCommand` (`apps/admin/src/features/entries/api/entries-api.ts:193`, `apps/admin/src/features/entries/api/entries-api.ts:207`).
- Offline-safe behavior exists in command execution: retryable failures queue command locally and optionally trigger sync (`apps/admin/src/features/commands/use-execute-command.ts:55`, `apps/admin/src/features/commands/use-execute-command.ts:59`, `apps/admin/src/features/commands/use-execute-command.ts:76`).
- Sync engine pushes queued commands to `/admin/sync/push` and applies pulled change payloads as row upserts into Dexie (`apps/admin/src/features/sync/sync-engine.ts:357`, `apps/admin/src/features/sync/sync-engine.ts:472`, `apps/admin/src/features/sync/sync-engine.ts:504`).
- API sync endpoints and push execution are wired correctly for queued commands (`apps/api/src/sync/sync.controller.ts:109`, `apps/api/src/sync/sync.controller.ts:315`, `apps/api/src/sync/sync.service.ts:147`).
- Root cause fixed: `handleUpdateEntry` previously emitted partial `changes` payload; now emits full updated row for sync pull consumers (`apps/api/src/commands/handlers/entry-handlers.ts:80`).
- Regression protection added: test now verifies update audit payload includes full row fields required by sync pull upsert (`apps/api/src/tests/commands/handlers/entry-handlers.test.ts:138`).

## Verification Evidence
- API validation suite passed (67 tests):
  - `bun test src/tests/sync/sync.controller.test.ts src/tests/sync/sync.service.test.ts src/tests/commands/handlers/entry-handlers.test.ts src/tests/commands/engine.test.ts`
- Admin validation suite passed (31 tests):
  - `bun test src/features/entries/entries-api.test.tsx src/features/commands/use-execute-command.test.tsx src/features/sync/sync-engine.test.ts src/features/entries/entry-edit.test.tsx`
- Test isolation fix: expanded eden-client mocks in admin tests to include `edenPostForTenant` and `edenPostMultipart` so combined-run integration checks are stable (`apps/admin/src/features/entries/entries-api.test.tsx:9`, `apps/admin/src/features/commands/use-execute-command.test.tsx:13`).

## Recommendations
1. Apply the same “full row in audit changes” rule to other entry-mutating command handlers (`createEntry`, `bulkUpdate`, `updateSingleton`) to keep pull-side contract consistent.
2. Add an API integration test that executes `updateEntry` via command engine then pulls sync changes and asserts `change.payload.id` exists.
3. Add a frontend-level integration test that simulates offline queue -> push -> pull for edited entry and verifies Dexie row update behavior.
