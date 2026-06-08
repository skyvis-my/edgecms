# Customer Journey Release Critique - 2026-06-04

Scope: EdgeCMS production release readiness across five customer journeys:
onboarding, content modeling, editorial publishing, media assets, and public
delivery.

Overall verdict: PASS for local P0/P1 journey blockers after fixes below.
External production readiness still requires deploy-time smoke proof against the
target Cloudflare environment.

## P0/P1 Findings Addressed

### Editorial Publishing - P1 Fixed

Finding: Archived entries showed a `Revert to Draft` action, but the action only
displayed a placeholder toast and did not mutate state.

Impact: Editor could not recover archived content through the visible publishing
journey.

Fix:

- `apps/admin/src/features/scheduling/components/publish-actions.tsx` now sends
  an `updateEntry` command setting status to `draft`.
- `apps/admin/src/features/scheduling/publish-actions.test.tsx` verifies the
  command payload.

### Editorial Publishing - P1 Fixed

Finding: Entry editor exposed editable `published` and `scheduled` statuses while
dedicated publish, unpublish, and schedule commands exist.

Impact: Editor could confuse content save with publish lifecycle changes, and
normal save payloads could bypass the intended publish action surface.

Fix:

- `apps/admin/src/features/entries/components/entry-form.tsx` makes lifecycle
  status read-only in the content editor.
- Create/update entry saves no longer send `status`.
- `apps/api/src/commands/handlers/entry-handlers.ts` rejects direct
  `published`/`scheduled` lifecycle changes through generic single-entry
  create/update handlers.
- `apps/admin/src/features/entries/components/entry-form.layout.test.tsx`
  verifies the disabled status control and update payload.
- `apps/api/src/tests/commands/handlers/entry-handlers.test.ts` verifies generic
  create/update publish lifecycle guards.

### Media Assets / Public Delivery - P1 Fixed

Finding: `AssetPicker` preview URLs used global `/api/public/assets/...` paths
instead of tenant-scoped public asset paths.

Impact: Selected media could preview through the wrong public route in tenant
workspaces.

Fix:

- `apps/admin/src/features/assets/asset-picker.tsx` now builds preview URLs with
  `buildAssetVariantPath` and the active tenant slug.
- `apps/admin/src/features/assets/asset-picker.test.tsx` verifies tenant-scoped
  preview URL output.

### Media Assets / Public Delivery - P1 Fixed

Finding: `AssetPicker` read the active tenant slug once from storage while
mounted, so previews could keep a stale tenant public asset path after a
workspace switch.

Impact: An editor switching tenants could inspect or save media references while
seeing a public preview URL for the previous tenant.

Fix:

- `apps/admin/src/features/assets/asset-picker.tsx` now subscribes to the
  tenant-switch event and updates preview URLs in-place.
- `apps/admin/src/features/assets/asset-picker.test.tsx` isolates tenant storage
  and verifies selected preview URLs update after tenant switch.

### Content Modeling / Public Delivery - P1 Fixed

Finding: Collection slug helper text pointed customers to stale
`/api/content/{slug}` endpoint shape.

Impact: New customers could model collections correctly but integrate against
the wrong public API path.

Fix:

- `apps/admin/src/features/collections/components/collection-form.tsx` now shows
  the tenant-scoped public API path.

### Release Critic - P1 Fixed

Finding: The full release quality gate was red during verification because
publishing-adjacent scheduler and webhook queue tests had stale assumptions.

Impact: P0/P1 journey fixes could not be accepted as release-ready while
`bun run check:all` failed.

Fix:

- `apps/api/src/tests/commands/handlers/scheduling-handlers.test.ts` now asserts
  the structured logger used by the handler.
- `apps/api/src/tests/webhooks/queue-consumer.test.ts` resets `fetch` between
  tests and uses a fresh `Response` per concurrent delivery.
- `apps/admin/src/features/entries/components/entry-form.layout.test.tsx`
  isolates mocked modules so the lifecycle status read-only assertion survives
  the full admin test suite.

### Editorial Publishing / AI Commands - P1 Fixed

Finding: `bulkUpdate` could still send `status` changes into generic entry
updates, and the AI bulk-update tool advertised bulk publishing even though
publishing lifecycle commands are the intended path.

Impact: Admin or AI command flows could bypass publish, unpublish, and schedule
guardrails at batch scale, with misleading command guidance.

Fix:

- `apps/api/src/commands/handlers/entry-handlers.ts` now validates bulk status
  changes against each entry before applying any update and rejects publish,
  schedule, or unpublish lifecycle changes through `bulkUpdate`.
- `apps/api/src/commands/commands.controller.ts` maps
  `INVALID_STATUS_TRANSITION` to HTTP 400 instead of falling through to 500.
- `apps/api/src/ai/prompts/tools/bulk-update.ts` no longer presents bulk
  publish/schedule/unpublish as valid `bulkUpdate` work.
- `apps/api/src/tests/commands/handlers/entry-handlers.test.ts` and
  `apps/api/src/tests/commands/commands.controller.test.ts` verify the guard and
  HTTP status mapping.

## Journey Verdicts

- Onboarding: PASS. No local P0/P1 blocker found in inspected auth, tenant, and
  first workspace path. Remaining production check: configured auth providers
  and seeded tenant/admin access.
- Content modeling: PASS after public API helper fix. Remaining production
  check: create collection, create entry, fetch public list/detail through
  tenant route.
- Editorial publishing: PASS after lifecycle/read-only, archived revert, and
  bulk lifecycle command fixes. Remaining production check: draft save, publish
  now, unpublish, archived revert, rejected bulk publish/update bypass, public
  read.
- Media assets: PASS after tenant-scoped asset picker URL fix. Remaining
  production check: accepted upload, unsafe-file rejection, attach media field,
  tenant-scoped public asset read.
- Public delivery: PASS after stale helper and asset URL fixes. Remaining
  production check: published content readable, draft/unpublished content absent,
  CORS and cache behavior on deployed worker.

## Verification

Commands passed:

- `bun test apps/admin/src/features/scheduling/publish-actions.test.tsx apps/admin/src/features/assets/asset-picker.test.tsx apps/admin/src/features/entries/components/entry-form.layout.test.tsx`
- `bun test apps/api/src/tests/commands/handlers/entry-handlers.test.ts apps/api/src/tests/commands/commands.controller.test.ts`
- `bun test apps/api/src/tests/webhooks/queue-consumer.test.ts`
- `bun run check:all` (re-run 2026-06-05 after bulk lifecycle guard)
- `bun run typecheck`
- `bun run --filter edgecms-admin typecheck`
- `bun run check:release`
- `bun run build`

Known test noise: admin tests still log an existing Dexie IndexedDB warning in
Node. Tests pass and exit 0.

## Release Checks Still Needed

Before production deploy, run against the target Cloudflare environment:

- Admin login and tenant selection with intended production auth config.
- Collection create/edit and public API path verification.
- Entry draft save, publish now, unpublish, archived revert, and public read.
- Admin or AI `bulkUpdate` lifecycle bypass rejection.
- Asset upload, blocked unsafe upload, media field attachment, and tenant-scoped
  asset public read.
- Draft/unpublished public API exclusion and CORS verification from a consuming
  origin.
