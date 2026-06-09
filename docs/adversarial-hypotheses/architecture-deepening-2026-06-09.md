# Architecture Deepening Adversarial Hypotheses

Owner: Skeptic
Date: 2026-06-09
Plan: `docs/plans/2026-06-09-edgecms-architecture-deepening-implementation-plan.md`
Prompt: How might this code break in production while happy-path tests still pass?

## Surface

Tenant isolation, publishing visibility, cache freshness, media selection state, collection condition rules, and field schema parity across admin/API/plugin surfaces.

## High-Priority Hypotheses

### H1: Tenant bleed in public reads
- Hypothesis: tenant resolution or tenant-aware filtering can be bypassed in public reads, especially when collection/entry filters are reused across tenants or merged from defaults.
- Trigger: request to `GET /api/public/...` for tenant B with tenant A-style `collectionSlug`, filter, or sort payload values; include cache/memoized list paths and shared query parsing helper behavior.
- Expected wrong behavior: public list/detail APIs return documents from wrong tenant, mix collections/entries across tenants, or resolve singleton fallback without tenant enforcement.
- Invariant: all public reads must derive tenant context once, apply it to repository/filter criteria, and include tenant identity in cache keying and cache invalidation.
- Test seam: `apps/api/src/tests/public/public.service.test.ts`, `apps/api/src/tests/public/public.controller.test.ts`, and `apps/api/src/public/query-filter.test.ts`; add explicit tenant mismatch and cross-tenant fixture assertions for public reads + cache metadata.
- Priority: High.
- Decision: Selected. Reason: tenant isolation violations are release-blocking and can expose cross-tenant content.

### H2: Draft/archived visibility leak
- Hypothesis: lifecycle visibility rules drift so draft or archived entries remain reachable through public or internal repository paths used by public delivery.
- Trigger: lifecycle transition sequence that moves entries across Draft/Scheduled/Published/Archived while using public-read paths and repository visibility filters.
- Expected wrong behavior: non-live entries (`draft`/`archived`) appear in public response payloads, command/repository caches include restricted states, or snapshots expose stale non-live content.
- Invariant: public delivery and repository query layers must expose only states defined as public-visible for the requested context; lifecycle transitions must never implicitly widen visibility.
- Test seam: `apps/api/src/tests/entries/entries.repository.test.ts`, `apps/api/src/tests/entries/entries.service.test.ts`, `apps/api/src/tests/public/public.service.test.ts`, `apps/api/src/tests/commands/engine.test.ts`; verify transitions and visibility assertions per state.
- Priority: High.
- Decision: Selected. Reason: publication correctness is core CMS contract and failure is high impact.

### H3: Stale cache after lifecycle transition
- Hypothesis: snapshot/cache invalidation is incomplete after publish/archive/unpublish/schedule updates, allowing stale list/detail responses.
- Trigger: entry lifecycle transition (including command-driven updates) occurs immediately before a cached public read or singleton fetch.
- Expected wrong behavior: users see old state, forbidden states remain visible, or fresh transitions are not reflected until TTL expiry/manual warmup.
- Invariant: lifecycle transitions must trigger deterministic cache/snapshot invalidation for all affected tenant+collection+singleton/public paths.
- Test seam: `apps/api/src/tests/cache/cache-warming.test.ts`, `apps/api/src/tests/commands/engine.test.ts`, `apps/api/src/tests/public/public.service.test.ts`; assert post-transition cache tag and key changes and that stale payloads are not served.
- Priority: High.
- Decision: Selected. Reason: stale cache breaks publishing correctness and can violate draft/archived visibility guarantees.

### H4: Media selection value drift
- Hypothesis: media manager state can desynchronize from picker submission payload, especially after sorting/filtering/folder navigation or context-menu actions.
- Trigger: change folder/filter/sort/order while media items are selected, then submit via picker and entry/media editor flows.
- Expected wrong behavior: wrong file id submitted, wrong item value sent in form state, or stale selection removed/duplicated after navigation.
- Invariant: selection storage must stay stable by canonical media id and sync with list rendering lifecycle before submit.
- Test seam: `apps/admin/src/features/assets/media-manager-utils.test.ts`, `apps/admin/src/features/assets/media-context-menu.test.tsx`, `apps/admin/src/features/assets/asset-picker.test.tsx`, `apps/admin/src/routes/_authenticated/tenants/$tenantSlug/media/index.test.ts`.
- Priority: High.
- Decision: Selected. Reason: media references are user-facing data pointers; drift causes broken links, broken forms, and silent data integrity issues.

### H5: Conditional field rule drift
- Hypothesis: conditional display/editability rules are evaluated from stale schema fragments or stale form state, causing hidden/revealed fields to mismatch rule intent.
- Trigger: edit one control field, then toggle visibility-related fields across rerenders and navigation in collection create/edit flows.
- Expected wrong behavior: users cannot edit expected fields, forbidden fields remain posted, or persisted values diverge from visible UI constraints.
- Invariant: conditional field evaluation should be derived from current schema + current form state and produce deterministic render/validation behavior.
- Test seam: `apps/admin/src/features/collections/components/collection-form.test.tsx`, `apps/admin/src/features/collections/collection-create.test.tsx`, `apps/admin/src/features/collections/collection-edit.test.tsx`.
- Priority: High.
- Decision: Selected. Reason: conditional field behavior directly affects data integrity in collection authoring workflows.

### H6: Field schema drift across admin/API/plugin usage
- Hypothesis: shared field option/semantics representation drifts between admin entry schema generation, API validation, and plugin field runtime, despite shared domain intent.
- Trigger: plugin-defined custom options/relations are interpreted differently by admin entry-form generation versus API schema checks or plugin field handlers.
- Expected wrong behavior: values saved via admin are rejected by API, or values accepted by API are rendered incorrectly in admin, with no clear migration path.
- Invariant: admin schema generation, API schema checks, and plugin-field parsing must remain semantically aligned for each field kind and option shape.
- Test seam: `apps/api/src/shared/schemas/field-options.test.ts`, `apps/api/src/tests/plugins/plugin-fields.test.ts`, `apps/admin/src/features/entries/components/entry-form-schema.test.ts`, `apps/api/src/tests/collections/collections.service.test.ts`.
- Priority: High.
- Decision: Selected. Reason: schema mismatch can corrupt content authoring and plugin interoperability with production data.

## Deferred / Watchlist

- Deferred hypothesis: cache key compression/normalization edge-cases that are currently covered by generic cache TTL behavior.
- Decision: Deferred. Reason: lower immediate signal than tenant/lifecycle/cache-invalidation and better handled after H3 passes.

## Completion Blockers

- No architecture blockers to drafting these hypotheses.
- Data blockers: existing behavior must be characterized first in each slice before adding focused tests, but that is non-blocking for this file creation.

## Plan Field Coverage Check

Each selected hypothesis includes the required plan fields: hypothesis, trigger, expected wrong behavior, invariant that must hold, test seam, priority, and decision.

## Slice Coverage Matrix

- Public Delivery Read Path: H1 covers tenant bleed in public reads.
- Entry Lifecycle Visibility: H2 covers draft/archived visibility leaks.
- Cache And Lifecycle Transitions: H3 covers stale cache after lifecycle transition.
- Media Asset Workspace: H4 covers media selection value drift.
- Collection Field Editor: H5 covers conditional field rule drift.
- Content Modeling Field Semantics: H6 covers field schema drift across admin/API/plugin usage.

## Skeptic Review Findings

### High: scheduled lifecycle commands do not produce cache invalidation tags

- Evidence: `apps/api/src/commands/handlers/scheduling-handlers.ts` mutates public visibility timing and lifecycle fields for `schedulePublish`, `scheduleUnpublish`, and `cancelSchedule` at lines 39-47, 116-124, and 176-196.
- Evidence: `apps/api/src/cache/invalidation.service.ts` only maps `publishNow` and `unpublishNow` lifecycle commands to `collection:{id}` and `entry:{id}` tags at lines 232-242; it has no `schedulePublish`, `scheduleUnpublish`, or `cancelSchedule` cases.
- Evidence: `apps/api/src/commands/engine.ts` routes all three scheduled lifecycle commands through the same post-success invalidation path, so missing extractor cases mean empty tags and no invalidation.
- Risk: list/detail/singleton snapshots generated before a scheduled publish/unpublish can remain stale until TTL expiry. This can hide newly live content or keep soon-unpublished content visible after schedule cancellation/transition.
- Required proof: add failing tests in `apps/api/src/tests/cache/invalidation.service.test.ts` for `schedulePublish`, `scheduleUnpublish`, and `cancelSchedule`, plus a public cache stale-after-schedule test before completing Slice 2 or integration gate.
- Resolution: Addressed in `apps/api/src/cache/invalidation.service.ts` and `apps/api/src/tests/cache/invalidation.service.test.ts` by mapping `schedulePublish`, `scheduleUnpublish`, and `cancelSchedule` to entry and collection cache tags.
- Verification: `bun test apps/api/src/tests/cache/invalidation.service.test.ts apps/api/src/tests/commands/engine.test.ts` passed on 2026-06-09.
- Blocker: Resolved.

### High: tenant-scoped entry commands can miss collection list invalidation

- Evidence: `apps/api/src/cache/invalidation.service.ts` resolves `collectionId` from `entryId` via `entriesRepository.findById(db, payload.entryId)` at lines 204-207 and from first bulk id at lines 208-213, but the extractor receives only `db`, command type, and payload at lines 193-197.
- Evidence: `apps/api/src/entries/entries.repository.ts` scopes `findById` to `tenantId ?? 'global'`, so extractor lookup without tenant scope can fail for tenant-owned entries.
- Evidence: public list snapshots are tagged by collection in `apps/api/src/public/public.service.ts` at lines 185-186, so entry-only invalidation does not reliably invalidate cached list snapshots.
- Risk: tenant public list snapshots can remain stale after `updateEntry`, `publishNow`, `unpublishNow`, or `bulkUpdate` when payload has only entry IDs.
- Required proof: pass tenant scope into tag extraction or resolve tags from post-handler audit data, then add tenant-scoped invalidation tests that prove collection tags are emitted for entry-only tenant commands.
- Resolution: Addressed in `apps/api/src/commands/engine.ts`, `apps/api/src/cache/invalidation.service.ts`, `apps/api/src/tests/cache/invalidation.service.test.ts`, and `apps/api/src/tests/commands/engine.test.ts` by passing tenant scope into cache-tag extraction and resolving entry-only collection tags with that tenant scope.
- Verification: `bun test apps/api/src/tests/cache/invalidation.service.test.ts apps/api/src/tests/commands/engine.test.ts` passed on 2026-06-09.
- Blocker: Resolved.

### Medium: asset picker hides stale selection without syncing form value

- Evidence: `apps/admin/src/features/assets/asset-picker.tsx` normalizes duplicate asset IDs at lines 73-80 and filters missing assets from rendered selected assets at lines 107-122.
- Evidence: the only form sync path is `emitSelection` at lines 196-208, called from user actions rather than from the normalization/filtering path.
- Risk: UI can show one valid selected asset while underlying form value still contains duplicate or missing asset IDs if user saves without interacting with the picker.
- Required proof: add an asset picker test where incoming value contains duplicate/missing IDs and submit/no-op save cannot emit stale values, then sync or validate canonical selection before submit.

### Medium: conditional field dependency options can drift from live field names

- Evidence: `apps/admin/src/features/collections/components/field-editor.tsx` passes `useFieldArray().fields` into each row as `allFields` at lines 45-100.
- Evidence: the conditional `dependsOn` select reads candidate names from `allFields` at lines 566-570, while each field name is separately watched per row. Field-array metadata can lag behind edited names.
- Risk: editor can persist `dependsOn` strings that no longer match current field names after rename/reorder, causing hidden/revealed entry fields to drift from intended rules.
- Required proof: add collection-form behavior test that renames a controlling field after a condition is configured and asserts `dependsOn` options/payload follow the current field name or intentionally block stale references.

## Skeptic Medium Follow-Up Investigation

Date: 2026-06-09

- Asset picker stale selection: Confirmed and resolved. `AssetPicker` now emits canonical selection after live assets prove incoming values contain duplicate IDs, missing IDs, or invalid variants. Regression test: `AssetPicker > normalizes duplicate or stale asset IDs into one live selected state`.
- Conditional dependency drift: Confirmed and resolved. `FieldEditor` now builds dependency options from live watched field values and clears `dependsOn`/`showWhen` when a source field rename makes the dependency invalid. Regression test: `FieldEditor > clears conditional dependsOn when the source field is renamed`.
- Verification: `bun test apps/admin/src/features/assets/asset-picker.test.tsx apps/admin/src/features/collections/components/collection-form.test.tsx` passed with 16 tests.
- Gate verification: `bun run check:types`, `bun run check:tests`, and `bun run check:lint` all exited 0 after the follow-up fixes; `git diff --check` also passed.
