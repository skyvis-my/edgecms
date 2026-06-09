# EdgeCMS Architecture Deepening Implementation Plan

## Source

- PRD: Current conversation, `$improve-codebase-architecture` candidates for all five deepening opportunities.
- Context docs: `AGENTS.md`, `docs/best-practices.md`, `docs/architecture-review.md`, `docs/Agentic_Skepticism_Playbook.md`, `docs/Cloudflare_Worker_Optimization_Playbook.md`, `docs/Subagents_Self_Learning_Memory.md`
- ADRs: `docs/architecture-decisions.md`
- Missing context docs: `CONTEXT.md` and `CONTEXT-MAP.md` were not found.

## Goal

Deepen the Modules identified in the architecture review without changing user-visible behavior: public delivery, entry lifecycle visibility, media asset workspace, collection field editing, and content modeling field semantics. The work should improve Locality, Leverage, and testability by moving scattered rules behind smaller, more behavior-rich Interfaces while preserving tenant isolation, publishing correctness, route contracts, and existing admin workflows.

## Non-Goals

- No migration from Elysia, Eden, TanStack Query, React Hook Form, ArkType, TypeBox, Zod, D1, KV, R2, or Cloudflare Workers.
- No change to public API routes, response shapes, auth model, tenant URL structure, cache semantics, or publishing semantics unless required to preserve current behavior.
- No rewrite of the full admin asset manager or collection builder UI.
- No broad styling pass, visual redesign, or copy rewrite.
- No deployment, remote smoke, or production/staging mutation.
- No attempt to eliminate all ArkType + TypeBox duplication; `docs/architecture-decisions.md` explicitly allows route-validator duplication for framework compatibility.

## Assumptions

- Current behavior is broadly intended, but the Modules are too Shallow -> verify with characterization tests before each refactor.
- Existing tests already cover many surfaces but may assert internals -> verify by adding public-behavior tests first where gaps exist.
- User-owned worktree changes are in progress -> verify with `git status --short` before execution and avoid reverting unrelated files.
- Content modeling can be improved by consolidating field semantics without reopening the route-validation ADR -> verify by keeping Elysia TypeBox validators intact.
- Public delivery and entry lifecycle share visibility rules -> verify by proving published, scheduled, draft, archived, tenant-scoped, and cache cases through existing service/repository tests.

## Slices

### Slice 1: Public Delivery Read Path

- Scope: Deepen public delivery around tenant-scoped collection reads, filter/sort parsing, cache metadata, and snapshot lookup while preserving current routes and headers.
- Files likely touched: `apps/api/src/public/public.service.ts`, `apps/api/src/public/public.controller.ts`, `apps/api/src/public/public.repository.ts`, `apps/api/src/public/query-filter.ts`, `apps/api/src/cache/snapshot.service.ts`, `apps/api/src/tests/public/public.service.test.ts`, `apps/api/src/public/query-filter.test.ts`, `apps/api/src/tests/cache/cache-warming.test.ts`
- Tests: public list/detail, singleton fallback, tenant mismatch, filter/sort errors, cache metadata, cache warming.
- Verify: `bun test apps/api/src/tests/public/public.service.test.ts apps/api/src/public/query-filter.test.ts apps/api/src/tests/cache/cache-warming.test.ts`
- Agent role: worker

### Slice 2: Entry Lifecycle Visibility

- Scope: Deepen lifecycle and public visibility rules for draft, published, scheduled, archived, command transitions, repository visibility, and snapshot eligibility.
- Files likely touched: `apps/api/src/shared/schemas/entry.ts`, `apps/api/src/entries/entries.service.ts`, `apps/api/src/entries/entries.repository.ts`, `apps/api/src/commands/handlers/entry-handlers.ts`, `apps/api/src/cache/snapshot.service.ts`, `apps/api/src/tests/entries/entries.service.test.ts`, `apps/api/src/tests/entries/entries.repository.test.ts`, `apps/api/src/tests/commands/engine.test.ts`, `apps/api/src/tests/public/public.service.test.ts`
- Tests: blocked lifecycle transitions, visible-entry queries, snapshot filtering, public-read misses, command audit/cache invalidation after lifecycle changes.
- Verify: `bun test apps/api/src/tests/entries/entries.service.test.ts apps/api/src/tests/entries/entries.repository.test.ts apps/api/src/tests/commands/engine.test.ts apps/api/src/tests/public/public.service.test.ts`
- Agent role: worker

### Slice 3: Media Asset Workspace

- Scope: Deepen media manager behavior so selection, folder navigation, search, sorting, preview, upload policy, context menu actions, and toolbar state have better Locality than one broad UI Module.
- Files likely touched: `apps/admin/src/features/assets/media-manager.tsx`, `apps/admin/src/features/assets/media-toolbar.tsx`, `apps/admin/src/features/assets/media-context-menu.tsx`, `apps/admin/src/features/assets/asset-picker.tsx`, `apps/admin/src/features/assets/media-manager-utils.ts`, `apps/admin/src/features/assets/media-manager-utils.test.ts`, `apps/admin/src/features/assets/media-context-menu.test.tsx`, `apps/admin/src/features/assets/asset-picker.test.tsx`, `apps/admin/src/routes/_authenticated/tenants/$tenantSlug/media/index.test.ts`
- Tests: selection state, context menu actions, folder navigation, sort/filter, upload policy display, asset picker selection value, media route smoke.
- Verify: `bun test apps/admin/src/features/assets/media-manager-utils.test.ts apps/admin/src/features/assets/media-context-menu.test.tsx apps/admin/src/features/assets/asset-picker.test.tsx apps/admin/src/routes/_authenticated/tenants/$tenantSlug/media/index.test.ts`
- Agent role: worker

### Slice 4: Collection Field Editor

- Scope: Deepen collection field editing rules so conditional display, array fields, relation/media options, and React Hook Form plumbing do not leak across the collection form Seam.
- Files likely touched: `apps/admin/src/features/collections/components/field-editor.tsx`, `apps/admin/src/features/collections/components/collection-form.tsx`, `apps/admin/src/features/collections/components/collection-form.test.tsx`, `apps/admin/src/features/collections/collection-create.test.tsx`, `apps/admin/src/features/collections/collection-edit.test.tsx`, `apps/api/src/shared/schemas/field-options.test.ts`
- Tests: add/remove/reorder fields, conditional-display rules, relation/media field options, default locale behavior, collection create/edit flows.
- Verify: `bun test apps/admin/src/features/collections/components/collection-form.test.tsx apps/admin/src/features/collections/collection-create.test.tsx apps/admin/src/features/collections/collection-edit.test.tsx apps/api/src/shared/schemas/field-options.test.ts`
- Agent role: worker

### Slice 5: Content Modeling Field Semantics

- Scope: Consolidate field semantics used by API schemas, admin collection forms, entry form schema generation, AI context, and plugin fields without changing the ArkType + TypeBox route-validation decision.
- Files likely touched: `apps/api/src/shared/schemas/collection-definition.ts`, `apps/api/src/shared/schemas/field-options.ts`, `apps/api/src/collections/collections.controller.ts`, `apps/api/src/collections/collections.service.ts`, `apps/admin/src/features/entries/components/entry-form-schema.ts`, `apps/admin/src/features/entries/components/entry-form-schema.test.ts`, `apps/api/src/tests/collections/collections.service.test.ts`, `apps/api/src/tests/plugins/plugin-fields.test.ts`
- Tests: field option parsing, entry form schema generation, collection service validation, plugin field compatibility, AI context field semantics if touched.
- Verify: `bun test apps/admin/src/features/entries/components/entry-form-schema.test.ts apps/api/src/shared/schemas/field-options.test.ts apps/api/src/tests/collections/collections.service.test.ts apps/api/src/tests/plugins/plugin-fields.test.ts`
- Agent role: worker

### Slice 6: Integration And Release Gate

- Scope: Run cross-slice checks, confirm no route/API drift, update docs only if new Module names or durable architecture lessons were introduced.
- Files likely touched: `docs/Subagents_Self_Learning_Memory.md` only if a new regression class or architecture lesson is discovered; otherwise no docs beyond the hypothesis file.
- Tests: focused slice tests first, then repo-level checks.
- Verify: `bun run check:types`, `bun run check:tests`, `bun run check:lint`
- Agent role: lead

## Adversarial Test Hypotheses

- File: `docs/adversarial-hypotheses/architecture-deepening-2026-06-09.md`
- Owner: Skeptic
- Prompt: "How might this code break in production while happy-path tests still pass?"
- Required fields: hypothesis, trigger, expected wrong behavior, invariant that must hold, test seam, priority, decision.
- TDD rule: execute one selected hypothesis per red-green cycle; defer low-value cases with a reason instead of bulk-writing speculative tests.
- Minimum required hypothesis areas: tenant bleed in public reads, draft/archived visibility leak, stale cache after lifecycle transition, media selection value drift, conditional field rule drift, field schema drift across admin/API/plugin usage.

## Agent Team

- Lead: owns sequencing, write-scope conflict control, integration, final verification, and docs decision.
- Worker A: public delivery read path. Write scope: `apps/api/src/public/**`, selected cache tests/helpers.
- Worker B: entry lifecycle visibility. Write scope: `apps/api/src/entries/**`, `apps/api/src/commands/handlers/entry-handlers.ts`, selected snapshot tests/helpers.
- Worker C: media asset workspace. Write scope: `apps/admin/src/features/assets/**`, media route tests.
- Worker D: collection field editor and content modeling semantics. Write scope: collection editor files, field option/schema files, entry form schema tests.
- Skeptic: owns `docs/adversarial-hypotheses/architecture-deepening-2026-06-09.md`, challenges tenant isolation, public visibility, cache invalidation, admin/API contract drift, test gaps, rollback risk, and ADR conflicts.

## Execution Order

1. Snapshot current dirty worktree and touched files -> verify: `git status --short`; record user-owned modified files before editing.
2. Create adversarial hypothesis file -> verify: file has required fields and at least one high-priority hypothesis per slice.
3. Add characterization tests for Slice 1 -> verify: selected public tests fail only for missing characterization or pass as current behavior proof.
4. Implement Slice 1 with smallest public-read Module deepening -> verify: Slice 1 tests pass.
5. Add characterization tests for Slice 2 -> verify: lifecycle visibility cases cover published, scheduled, draft, archived, tenant mismatch.
6. Implement Slice 2 -> verify: Slice 2 tests pass plus Slice 1 tests still pass.
7. Add characterization tests for Slice 3 -> verify: media state/action behavior covered before moving behavior.
8. Implement Slice 3 -> verify: Slice 3 tests pass.
9. Add characterization tests for Slice 4 -> verify: field editor behavior covered before moving behavior.
10. Implement Slice 4 -> verify: Slice 4 tests pass.
11. Add characterization tests for Slice 5 -> verify: field semantics behave consistently across API/admin/plugin seams.
12. Implement Slice 5 without changing route validators beyond necessary wiring -> verify: Slice 5 tests pass.
13. Run integration gate -> verify: `bun run check:types`, `bun run check:tests`, `bun run check:lint`.
14. Run skeptic review against final diff -> verify: unresolved High severity finding blocks completion unless user explicitly accepts risk.

## Risks

- Tenant bleed in public reads -> mitigation: negative tenant tests before public-read refactor and cache-key checks after.
- Public draft/archived leak -> mitigation: lifecycle visibility tests across repository, snapshot, and public service.
- Cache invalidation regression -> mitigation: command/cache tests for lifecycle changes and public cache tags.
- ADR conflict from over-consolidating schemas -> mitigation: keep TypeBox route validators and document any intentional duplication left in place.
- Admin asset UI regression -> mitigation: behavior tests for state/actions before moving logic; no visual redesign.
- React Hook Form breakage in collection editor -> mitigation: keep form interaction tests focused on rendered user flows, not only helper behavior.
- Worker CPU or request-path regression -> mitigation: use Worker optimization checklist before public-read/cache changes.
- User-owned dirty worktree conflict -> mitigation: inspect status before each slice and avoid reverting unrelated files.

## Completion Criteria

- Public delivery tests prove tenant-scoped public reads, filters, cache metadata, and singleton fallback still behave correctly.
- Entry lifecycle tests prove public visibility and command transitions still behave correctly.
- Media tests prove asset selection, folder/search/sort/context actions, and picker values still behave correctly.
- Collection/editor tests prove field editor rules and entry schema generation still behave correctly.
- Field semantics tests prove admin/API/plugin usage stays aligned without violating the ArkType + TypeBox ADR.
- `bun run check:types`, `bun run check:tests`, and `bun run check:lint` pass, or every failure is classified as pre-existing with evidence.
- Skeptic review has no unresolved High severity findings.
