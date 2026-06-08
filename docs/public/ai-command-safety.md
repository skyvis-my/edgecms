# AI Command Safety

EdgeCMS AI commands must stay auditable and previewable. Current proof is schema and workflow-boundary proof, not autonomous mutation approval.

## Command Envelope

AI-generated commands use the shared command envelope in `packages/schemas/src/commands.ts`:

- `type`: supported command type only.
- `payload`: command-specific data.
- `actor.source`: `ai`.
- `dryRun`: use `true` for preview.
- `timestamp`: ISO timestamp.

Invalid command types and missing required payload fields must fail schema validation before execution.

## Audit Rules

- Keep dry-run output visible before mutation.
- Store command result status as `success`, `failed`, or `dry_run`.
- Do not let plugin tools generate unsupported command types.
- Keep rejection messages clear enough for reviewer action.
- Treat schema tests as local proof only; production command safety still needs route/service tests for each workflow.
