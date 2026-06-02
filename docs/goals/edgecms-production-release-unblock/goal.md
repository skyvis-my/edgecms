# EdgeCMS Production Release Unblock

## Intent

Unblock the blocked EdgeCMS production release by resolving the external/operator gates that prevented the prior `edgecms-production-release` goal from completing.

This is a follow-on goal, not a repeat of local release hardening. The prior goal already committed local release-readiness gates and ended blocked because production and staging resources, release candidate ownership, and deployment evidence were not proven.

## Source Blocked Goal

- Prior goal: `docs/goals/edgecms-production-release/goal.md`
- Prior state: `docs/goals/edgecms-production-release/state.yaml`
- Final audit: `docs/goals/edgecms-production-release/notes/T999-final-audit-receipt.md`
- Cloudflare prereqs: `docs/goals/edgecms-production-release/notes/T003-cloudflare-prereqs-receipt.md`
- Deploy blocker: `docs/goals/edgecms-production-release/notes/T005-deploy-task-blocked-receipt.md`
- RC scope blocker: `docs/goals/edgecms-production-release/notes/T009-rc-scope-partition-receipt.md`

## Completion Proof

Completion requires one of these outcomes:

1. Release unblocked: release owner has frozen RC scope, Cloudflare staging/production resources and non-secret binding IDs are real, `bun run check:release` is green, rollback/preflight proof exists, and staging/prod execution may safely move to a deploy goal.
2. Release still blocked: a receipt names the exact missing operator decision, Cloudflare resource, approval, or credential gate, with command/file evidence and the next owner action.

## Oracle

- `git status` proves whether RC scope is isolated or explicitly approved.
- `bun run check:release` is green after real Cloudflare D1/KV IDs are installed, or red with exact blocker evidence.
- Cloudflare read-only checks prove staging/production Workers, bindings, resources, and secret names exist without exposing secret values.
- Release owner decision receipt proves whether broader API/admin hardening changes are in or out of EdgeCMS `0.1.0` RC.
- Judge final audit maps every prior blocker to resolved, deferred, or still blocked.

## Non-Negotiables

- Do not deploy while `bun run check:release` is red.
- Do not read or persist secret values.
- Do not replace placeholder IDs with guessed values.
- Do not freeze unrelated dirty tree entries as RC without owner/Judge approval.
- Do not run production migrations, rollback, D1 restore, or production deploy without explicit release-task authority.
- Preserve unrelated user work.

## Starter Command

`/goal Follow docs/goals/edgecms-production-release-unblock/goal.md.`
