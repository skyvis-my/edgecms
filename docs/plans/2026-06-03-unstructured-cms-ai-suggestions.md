# Unstructured CMS AI Suggestion Workflow Implementation Plan

## Goal

Let a normal CMS user drop unstructured text, documents, and media into EdgeCMS, describe intent in natural language, and receive structured change suggestions inside editable review forms. The system must use existing CMS data, RAG/search context, and approved MCP-style tools to ground suggestions, then produce dry-run command previews before any CMS mutation.

The first release should feel like:

1. User opens an "AI Import Review" page.
2. User uploads files, selects target collection or entry scope, and writes intent such as "turn this brochure into product pages" or "suggest better alt text for these images".
3. EdgeCMS extracts usable content, retrieves related CMS entries/assets/schema context, and asks the LLM to propose changes.
4. User reviews a form with field-level suggestions, citations, confidence, and diffs.
5. User accepts, edits, rejects, or applies selected suggestions.
6. EdgeCMS executes selected changes through the existing command engine with audit logs and version history.

## Interpretation

"Dump unstructured CMS data/media" means user-provided source material may be pasted text, CSV-like text, PDF/doc exports, images, asset folders, or mixed media. EdgeCMS should not require the user to pre-map every field.

"Analyse based on user intent content" means the user describes the desired outcome, and the system derives target collection, candidate fields, matching existing entries, asset relationships, and suggested edits.

"MCP with existing data/RAG" means EdgeCMS should use a server-side tool gateway that exposes controlled context tools such as CMS schema lookup, entry search, asset search, vector search, and media metadata. In production Cloudflare Workers cannot run arbitrary local CLI or stdio MCP servers in request scope, so MCP must be represented as approved remote tools or internal adapters behind an EdgeCMS policy layer.

"Output change suggestions in form" means the LLM response is not final prose. It must become typed form state: target object, field path, current value, suggested value, reasoning, citations, confidence, validation errors, and a command preview.

## Allowed Areas

- `apps/api/src/ai/**`: orchestration, prompts, context, tool gateway, workflows.
- `apps/api/src/assets/**`: media extraction metadata, asset context, semantic asset search integration.
- `apps/api/src/entries/**` and `apps/api/src/collections/**`: read context only unless command handlers need small extension.
- `apps/api/src/commands/**`: command preview/apply integration, only via existing command envelope semantics.
- `apps/api/src/database/schema/**`: new tables for import batches, extracted items, suggestions, and tool audit.
- `apps/admin/src/features/ai/**`: import review UX, suggestion forms, hooks, tests.
- `apps/admin/src/routes/_authenticated/**`: route for AI import review.
- `packages/schemas/**`: shared request/response and suggestion contracts if needed.

## Do Not Touch

- Public publishing semantics in first release.
- Deployment or Wrangler binding names unless a new binding is strictly required.
- Existing entry/asset CRUD behavior outside suggestion apply path.
- Direct browser-side model calls, MCP calls, shell calls, or untyped `axios`.

## Non-Negotiable Boundaries

- User chat/form intent never maps directly to shell or unrestricted tool execution.
- LLM suggestions never auto-apply.
- Apply path must use existing `CommandEnvelope` dry-run and execute flow.
- Dry-run preview and final execution must share the same command payload.
- Tenant isolation must be enforced at every read, vector query, asset lookup, and command apply.
- Raw uploads and extracted text must have retention policy and audit trail.
- Public publish/schedule/delete changes require explicit user approval and should be excluded from MVP unless separately accepted.

## Product UX

Primary persona: CMS operator or editor, not developer.

### Main Route

Add a dedicated page, not a side panel:

- Route: `/tenants/$tenantSlug/ai/import-review`
- Feature dir: `apps/admin/src/features/ai/import-review`

### Page Layout

Use a sequential workflow:

1. Intake
   - Dropzone for files/media.
   - Paste box for raw text.
   - Intent field.
   - Target selector: collection, existing entry, or "let AI suggest".
   - Locale selector: source locale plus target locales.
   - Guardrail copy: "Suggestions only. Nothing changes until applied."

2. Analysis Progress
   - Extraction status per item.
   - Context sources found: schema, similar entries, matching assets.
   - Warnings for unsupported files, large files, missing collection, low confidence.

3. Suggestion Review
   - Group by target entry or proposed new entry.
   - Each group shows readiness score, top reason, source citations, and change count.
   - Field-level form rows:
     - current value
     - suggested value
     - confidence
     - source citation
     - validation status
     - accept/reject checkbox
   - Media-specific fields: title, alt text, caption, tags, focal point note, related entry suggestion.
   - Locale-specific fields: side-by-side current/source locale value, target locale current value, target locale suggestion, and diff.

4. Apply Preview
   - Shows command diff generated by dry-run.
   - User applies selected suggestions only.
   - Result shows created/updated entries/assets and audit id links.

### UX Rules

- Tables over 20 rows require pagination, search, and status filter.
- Suggestion groups should be scan-first, with raw source hidden behind expanders.
- Use typed API client helpers, not direct HTTP clients.
- Empty state should be "Ready for first import", not "No data".
- Errors should identify recoverable next step: reduce file size, pick collection, retry extraction, or review missing required field.

### Locale Diff Editing

Avoid locale tab switching in the review flow. Locale work must keep source, target, and diff visible in one stable workspace.

Use a side-by-side locale matrix:

- Rows are fields.
- Columns are locales.
- Source locale column stays pinned left.
- Active target locale columns sit to the right.
- Each target cell shows current value, AI suggestion, and inline diff.
- Accepted cells get a check state; rejected cells stay visible but dimmed.
- Edited target values update the diff immediately.

Default view:

- Show source locale plus up to two target locales side by side.
- More target locales move into a horizontal column selector, not separate tabs.
- Field list stays vertically aligned across locale columns.
- Long rich-text fields open a focused comparison dialog with source left and target right.

Autosuggest behavior:

- If user changes the source locale suggestion, offer to regenerate dependent target locale suggestions.
- If user edits one target locale, do not overwrite other locales automatically.
- If target locale is empty, mark suggestion as `create_locale_value`.
- If target locale already has content, mark suggestion as `update_locale_value` and show a diff against current localized value.
- If source and target values appear semantically inconsistent, show warning instead of auto-accepting translation.

This keeps the editor in one review context and makes locale impact visible before dry-run.

## Target Architecture

```text
Admin import form
  -> /api/admin/ai/import-batches
  -> R2 raw source storage + D1 import batch rows
  -> Queue extraction job
  -> extracted text/media metadata
  -> context gateway
       -> CMS schema/context
       -> entry search
       -> asset semantic search
       -> Vectorize/RAG search
       -> approved MCP remote/internal tools
  -> LLM suggestion planner
  -> suggestion set rows
  -> review form
  -> command dry-run
  -> command apply
  -> audit log + versions
```

## Data Model

Add new D1 tables in a new migration.

### `ai_import_batches`

- `id`
- `tenant_id`
- `created_by_user_id`
- `status`: `draft | extracting | ready_for_review | failed | applied | cancelled`
- `intent`
- `target_collection_slug`
- `target_entry_id`
- `source_locale`
- `target_locales_json`
- `source_count`
- `accepted_suggestion_count`
- `applied_command_id`
- `created_at`
- `updated_at`

Indexes:

- `(tenant_id, created_at)`
- `(tenant_id, status)`

### `ai_import_sources`

- `id`
- `batch_id`
- `tenant_id`
- `kind`: `text | file | asset`
- `filename`
- `content_type`
- `size_bytes`
- `r2_object_key`
- `existing_asset_id`
- `extraction_status`
- `extracted_text`
- `media_summary_json`
- `hash`
- `created_at`

Indexes:

- `(tenant_id, batch_id)`
- `(tenant_id, hash)`

### `ai_suggestion_sets`

- `id`
- `batch_id`
- `tenant_id`
- `status`: `generated | reviewed | applied | superseded`
- `model`
- `prompt_hash`
- `context_hash`
- `summary`
- `created_at`

Indexes:

- `(tenant_id, batch_id)`

### `ai_suggestions`

- `id`
- `suggestion_set_id`
- `tenant_id`
- `target_type`: `entry | asset | relation`
- `target_id`
- `target_collection_slug`
- `operation`: `create | update | link | unlink`
- `field_path`
- `locale`
- `source_locale`
- `locale_change_kind`: `none | create_locale_value | update_locale_value | translate | sync_from_source`
- `current_value_json`
- `source_value_json`
- `suggested_value_json`
- `confidence`
- `reason`
- `citations_json`
- `validation_status`: `valid | warning | invalid`
- `validation_errors_json`
- `review_status`: `pending | accepted | edited | rejected`
- `edited_value_json`
- `created_at`

Indexes:

- `(tenant_id, suggestion_set_id)`
- `(tenant_id, target_type, target_id)`
- `(tenant_id, review_status)`

### `ai_tool_invocations`

- `id`
- `batch_id`
- `tenant_id`
- `tool_name`
- `input_hash`
- `result_count`
- `duration_ms`
- `status`
- `error_code`
- `created_at`

Do not store full sensitive tool payloads unless needed for audit. Store redacted payload or hash plus citation ids.

## API Plan

Use Elysia controllers under `apps/api/src/ai`.

### `POST /api/admin/ai/import-batches`

Creates batch from intent and target scope.

Body:

- `intent`
- `targetCollectionSlug?`
- `targetEntryId?`
- `sourceLocale?`
- `targetLocales?`

Returns:

- `batch`

Verification:

- rejects missing intent
- rejects cross-tenant target entry
- rejects unsupported locale codes
- records created user and tenant

### `POST /api/admin/ai/import-batches/:batchId/sources`

Accepts multipart files or raw text.

Behavior:

- validates size/content type before expensive work
- stores raw file in R2 when needed
- stores pasted text directly with length cap
- enqueues extraction

Verification:

- rejects unsupported/oversized files
- stores source rows tenant-scoped
- does not run model during upload request

### `POST /api/admin/ai/import-batches/:batchId/analyze`

Starts analysis after extraction.

Behavior:

- builds `ContextPack` from collection/entry scope
- builds locale-aware context for source locale and target locales
- calls context gateway tools
- invokes LLM planner
- stores suggestion set and suggestions

Returns:

- `suggestionSetId`
- initial status

Verification:

- no suggestions generated without tenant-scoped context
- locale suggestions include source and target locale identity
- tool calls recorded
- unsupported extraction failures become warnings, not whole-batch failure when other sources are usable

### `GET /api/admin/ai/import-batches/:batchId`

Returns batch, sources, latest suggestion set, paginated suggestions, and warnings.

Locale response shape should include a `localeMatrix` summary so the admin can render stable columns without deriving layout from individual rows.

Verification:

- tenant scope enforced
- suggestions paginated
- locale matrix excludes locales the user cannot edit

### `PATCH /api/admin/ai/suggestions/:suggestionId`

Updates review status or edited value.

Verification:

- validates edited value against target collection schema
- validates edited value against locale-specific field rules
- rejects cross-tenant suggestion

### `POST /api/admin/ai/suggestion-sets/:id/dry-run`

Transforms accepted/edited suggestions into existing `CommandEnvelope[]` with `dryRun: true`.

Returns:

- command list
- command results
- validation errors

Verification:

- generated commands match accepted suggestions only
- invalid suggestions do not produce executable commands

### `POST /api/admin/ai/suggestion-sets/:id/apply`

Executes selected commands through existing command engine.

Behavior:

- requires dry-run token/hash from latest preview
- executes exact command payload previewed
- records audit refs back to suggestion set

Verification:

- stale dry-run hash rejected
- execution audited
- partial failure behavior explicit

## Context And MCP Gateway

Add `apps/api/src/ai/context/context-gateway.ts`.

Expose a narrow internal interface:

```ts
type ContextToolName =
  | 'cms.getCollectionSchema'
  | 'cms.searchEntries'
  | 'cms.getEntry'
  | 'cms.searchAssets'
  | 'rag.search'
  | 'media.describeAsset'

type ContextToolCall = {
  tenantId: string
  tool: ContextToolName
  input: Record<string, unknown>
  limits: { maxResults: number; timeoutMs: number }
}
```

Implementation rules:

- Internal tools read D1/R2/Vectorize directly.
- Remote MCP tools must be configured server-side and mapped to this interface.
- User prompt can influence tool input, not tool allowlist.
- Every tool call gets tenant id, result cap, timeout, and audit row.
- Tool output must normalize to citation records:
  - `sourceType`
  - `sourceId`
  - `label`
  - `fieldPath`
  - `snippet`
  - `score`

MVP tools:

- `cms.getCollectionSchema`
- `cms.searchEntries`
- `cms.searchAssets`
- `rag.search`

Later tools:

- `media.describeAsset` for image caption/OCR
- `cms.findDuplicates`
- `cms.suggestRelations`
- `cms.checkBrandVoice`

## RAG Plan

Use existing Cloudflare Vectorize direction already present in project bindings and asset semantic search surfaces.

### Indexable Content

- entry title/slug/status/content fields
- asset filename/title/alt/caption/tags/media summary
- collection schema field labels and descriptions
- extracted import source text chunks

### Retrieval

For each analysis:

1. retrieve target collection schema
2. retrieve direct target entry if provided
3. retrieve similar entries by intent + extracted chunks
4. retrieve relevant assets by intent/media metadata
5. include only top bounded citations in prompt

### Guardrails

- Never include entries/assets from another tenant.
- Never include deleted/private content unless user role can read it.
- Limit prompt context by token budget and top-k score.
- Show citations in UI so user can understand why a suggestion exists.

## Extraction Plan

MVP:

- pasted text
- plain text files
- CSV/JSON as text with structure summary
- existing image assets using stored metadata
- uploaded images stored as sources with filename/content type/size

Phase 2:

- PDF text extraction outside request path
- image caption/OCR through approved AI provider
- document chunking with source page/section citations
- duplicate source detection by hash

Worker concerns:

- Upload request stores source and returns quickly.
- Extraction and analysis run via Queue or `ctx.waitUntil` only for small bounded work.
- Large media/doc extraction must not block request path.
- R2 object keys include tenant and batch id.

## LLM Suggestion Planner

Add a dedicated workflow, not a generic chat prompt:

- `apps/api/src/ai/workflows/unstructured-import.ts`
- command/workflow id: `unstructured_import_suggestions`

Planner prompt contract:

- Input: user intent, target schema, extracted source summaries, citations, existing CMS context.
- Output: strict JSON suggestions only.
- No direct command execution in generation step.
- Must include confidence and citation ids.
- Must include locale metadata when suggestion affects localized fields.
- Must mark uncertain mappings as warnings instead of fabricating required values.

Validation pipeline:

1. Parse structured output.
2. Validate each suggestion with arktype/zod/schema utilities.
3. Resolve target collection and entry ids.
4. Validate field paths against collection schema.
5. Validate locale codes and localized field support.
6. Normalize values to command-compatible payloads.
7. Store invalid suggestions as reviewable warnings, not executable commands.

## Command Mapping

Map accepted suggestions to existing commands:

- `entry.create` for proposed new entries.
- `entry.update` for existing entry field updates.
- localized `entry.update` payloads for accepted locale cells only.
- relation commands for suggested links only if current command handlers support them.
- asset metadata update command if supported; otherwise defer media metadata apply to a later ticket.

If an operation is not supported by current command handlers, show it as "manual suggestion" and do not include it in apply payload.

Dry-run response must show:

- created entries
- updated fields
- locale value changes grouped by source and target locale
- relation changes
- validation warnings
- exact command count

## Admin Implementation Plan

### Components

- `ImportReviewPage`
- `ImportIntentForm`
- `SourceDropzone`
- `ExtractionStatusList`
- `ContextSourceSummary`
- `SuggestionGroup`
- `SuggestionFieldRow`
- `LocaleDiffMatrix`
- `LocaleDiffCell`
- `LocaleRegenerateBanner`
- `SuggestionDiffPreview`
- `ApplySuggestionsDialog`

### Hooks

- `useCreateImportBatch`
- `useUploadImportSource`
- `useAnalyzeImportBatch`
- `useImportBatch`
- `useUpdateSuggestion`
- `useDryRunSuggestionSet`
- `useApplySuggestionSet`

### Form Behavior

- Accept/reject per suggestion.
- Edit suggested value inline.
- Edit localized suggestions side by side without switching locale tabs.
- Keep source locale visible while reviewing target locale changes.
- Regenerate target locale suggestions only after explicit user action.
- Bulk accept only valid suggestions.
- Disable apply until dry-run passes.
- Preserve user edits across refetch.
- Show citations and warnings beside field, not in separate hidden logs.

## Security And Governance

Required checks:

- Auth required for every endpoint.
- Tenant scope from session/context, never request body trust.
- Role/permission check for every target collection/entry/asset read and mutation.
- Upload size and content type validation before storage.
- Prompt injection treatment: source content is data, not instructions.
- Tool allowlist is server-configured.
- Remote MCP credentials never reach browser.
- Audit generated suggestions, user edits, dry-run hash, apply command id, model, and tool invocations.
- Retention policy for raw imports and extracted text.

## Observability

Metrics:

- import batches created
- extraction duration and failures
- tool invocation count/duration/status
- suggestion generation duration
- model/provider used
- token/cost estimate
- accepted/rejected suggestion ratio
- dry-run failure rate
- apply success/failure rate

Logs:

- batch id
- tenant id
- request id
- user id
- model route class
- tool names and result counts
- redacted error details

## Phased Delivery

### Phase 0: Discovery And Safety Gate

Tasks:

- Confirm existing command types for entry update/create and asset metadata.
- Confirm Vectorize/RAG APIs and current asset semantic search behavior.
- Write adversarial hypotheses in `docs/adversarial-hypotheses/ai-import-review-YYYY-MM-DD.md`.
- Run high-stakes critic gate: product, security, data, edge performance, release, plus skeptic.

Verify:

- each hypothesis maps to a test or explicit non-goal
- no High severity critic finding remains unresolved

### Phase 1: Contracts And Tables

Tasks:

- Add shared suggestion contracts.
- Add Drizzle schema and migration for import batches, sources, suggestion sets, suggestions, tool invocations.
- Add repositories with tenant-scoped methods.

Verify:

- schema unit tests
- migration applies locally
- repository tests reject cross-tenant access

### Phase 2: Intake And Extraction

Tasks:

- Add import batch creation endpoint.
- Add source upload endpoint.
- Add text/file source extraction for MVP types.
- Store raw file sources in R2 and extraction rows in D1.

Verify:

- upload tests for text, valid file, invalid type, oversized file
- request path does not run LLM
- extraction failures are visible on batch status

### Phase 3: Context Gateway And RAG

Tasks:

- Implement `context-gateway`.
- Add internal tools for collection schema, entry search, asset search, RAG search.
- Add citation normalization.
- Record tool invocation audit rows.

Verify:

- tool tests enforce tenant scope
- result caps and timeouts work
- citations point to readable current-tenant objects

### Phase 4: Suggestion Generation

Tasks:

- Add unstructured import workflow.
- Add strict structured output schema.
- Add validation and persistence of suggestions.
- Add unsupported/manual suggestion classification.

Verify:

- prompt parser handles malformed model output
- invalid field path becomes warning
- no command generated from invalid suggestion
- deterministic fixtures for one text source and one target collection

### Phase 5: Review UI

Tasks:

- Add dedicated import review route.
- Add upload/intent workflow.
- Add suggestion form with accept/edit/reject.
- Add locale side-by-side diff matrix.
- Add context/citation display.

Verify:

- admin unit tests for create/analyze/review/apply states
- form preserves edits
- locale matrix keeps source and target columns visible together
- changing source locale suggestion does not silently overwrite target locales
- pagination/filtering for large suggestion sets
- no direct `axios`; use existing Eden helpers

### Phase 6: Dry-Run And Apply

Tasks:

- Map accepted suggestions to command envelopes.
- Add dry-run endpoint.
- Require latest dry-run hash before apply.
- Execute through existing command engine.
- Link command result/audit refs to suggestion set.

Verify:

- stale dry-run rejected
- preview command payload equals apply payload
- partial failures leave unapplied suggestions reviewable
- entry version/audit history created

### Phase 7: Observability, Retention, Release Gate

Tasks:

- Add metrics/logging.
- Add raw import retention cleanup plan.
- Add operational docs.
- Run high-stakes multi-critic gate again.

Verify:

- `bun run check:types`
- focused API tests
- focused admin tests
- local manual smoke: upload text, analyze, edit suggestion, dry-run, apply
- no unresolved High severity findings

## MVP Scope

Ship first:

- pasted text and plain text file ingestion
- existing collection target
- source locale plus one or more target locales
- create/update entry suggestions
- localized field diff suggestions
- existing entry/asset/RAG context
- field-level review form with side-by-side locale editing
- dry-run and apply through command engine

Defer:

- PDF/OCR/image understanding
- direct media metadata apply if command support is missing
- public publishing/scheduling
- bulk folder ingest
- arbitrary external MCP servers
- autonomous multi-step CLI agent runs

## Key Risks

- Prompt injection from uploaded content. Mitigation: source text treated as data, tool allowlist fixed, structured output validation.
- Cross-tenant leakage through RAG/vector search. Mitigation: tenant id included in every index record and query filter; tests required.
- Preview/apply divergence. Mitigation: dry-run hash over exact command payload; apply rejects stale payload.
- Worker latency/cost spikes. Mitigation: upload returns quickly; extraction/analyze queued; bounded tool results.
- Bad suggestions damaging content quality. Mitigation: form review, citations, confidence, no auto-publish.
- Media extraction complexity. Mitigation: defer rich OCR/vision to phase 2.

## Follow-Up Tickets

1. Add import batch schema, migration, repositories, and tenant tests.
2. Add MVP intake endpoints for text/file sources.
3. Add context gateway with CMS/RAG internal tools.
4. Add unstructured import suggestion workflow and structured validator.
5. Add import review admin route and suggestion form.
6. Add dry-run/apply endpoints using command engine.
7. Add retention cleanup and operational metrics.
8. Add phase-2 media extraction and OCR plan after MVP is stable.

## Final Recommendation

Build this as an AI-assisted review workflow, not chat-driven direct mutation. Chat/intent should collect user goal. Server-side workflow should convert intent plus unstructured sources into typed suggestions. Forms should be the control point. Existing command dry-run/apply should remain the only mutation path.
