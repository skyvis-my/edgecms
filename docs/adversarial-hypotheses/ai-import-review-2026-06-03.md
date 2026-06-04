# AI Import Review Adversarial Hypotheses

## Tenant Isolation

- Cross-tenant `targetEntryId` could leak into context or mutate another tenant. Test: batch creation rejects entry ids outside current tenant and apply uses command engine with current tenant scope.
- Context tools could return global or another tenant's collections, entries, assets, or vector matches. Test: every context tool requires `tenantId`, result caps, and tenant-scoped repository calls.
- Existing generic AI context builder could leak collections or current entry data if it omits tenant scope. Test: `buildContextPackFromDb` passes `tenantId` to collection and entry repositories.

## Command Safety

- Accepted suggestions could produce destructive/public commands. Test: import mapper only emits `createEntry` and `updateEntry` for MVP; delete, publish, schedule, unpublish, cancel, transaction, and asset metadata commands are excluded.
- Dry-run and apply payloads could diverge after edits. Test: apply requires latest dry-run hash and executes stored preview payload, not regenerated suggestions.
- Dry-run could skip existing diff/audit semantics. Test: dry-run calls `executeCommand` with `dryRun: true`.

## Tool And Prompt Safety

- Prompt-injected source text could request unauthorized tool or shell execution. Test: context gateway uses server-side allowlist; source text only influences tool input.
- Browser could receive remote MCP credentials. Test: import detail response only returns normalized citations and tool audit metadata, never remote config.

## Raw Source Retention

- Raw files or extracted text could persist forever. Test: source rows include `expires_at`, `purged_at`, and purge audit fields; follow-up cleanup job must delete expired R2 objects before release.
- Unsupported and oversized files could trigger expensive extraction/model calls. Test: upload validates size/content type before storage and does not run model.

## Worker Runtime

- Upload could block on LLM/vector/OCR. Test: upload endpoint only stores source row/R2 object and returns; analyze is explicit separate call.
- Context retrieval could exceed edge budgets. Test: all context tools enforce result caps and timeouts.
