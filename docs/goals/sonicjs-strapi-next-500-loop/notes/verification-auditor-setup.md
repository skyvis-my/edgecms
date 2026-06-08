# Verification Auditor Setup

Date: 2026-06-08
Role: Verification/Auditor
Loop: `sonicjs-strapi-next-500-loop` (next tranche setup)

Scope inspected for this setup only:

- `scripts/goalbuddy-candidate-check.ts`
- `docs/goals/sonicjs-differentiator-loop/check-significant-improvements.ts`
- `docs/goals/sonicjs-differentiator-loop/state.yaml`
- `docs/goals/sonicjs-differentiator-loop/significant-improvements.md`
- `scripts/docs-claim-scan.ts`
- `scripts/docs-link-check.ts`
- `docs/goals/sonicjs-differentiator-loop/goal.md`

## Checker invariants for next 500-candidate tranche

- Ledger path for this loop should be `docs/goals/sonicjs-strapi-next-500-loop/significant-improvements.md`.
- Ledger rows must be `| C101 | ... | status | ... |` through `| C600 | ... |`.
- Candidate IDs should cover exactly 500 unique IDs: `C101..C600`.
- `status` remains one of `met|queued|proposed|blocked`.
- `met` is terminal and requires verifiable proof in this loop’s receipts.
- No row in range `C101..C600` may be `queued`, `proposed`, or `blocked` when loop completion is marked.

## Met-count and done-state invariants

- Expected final state for completion:
  - `total = 500`
  - `met = 500`
  - `queued = 0`
  - `proposed = 0`
  - `blocked = 0`
- `goal.state.yaml` for the loop must have `goal.status: done` at final audit and no required active task.
- Final audit receipt should explicitly set:
  - `full_outcome_complete: true`
  - `met_count: 500`
- Completion must be blocked if any of `queued|proposed|blocked` remains non-zero in C101..C600.

## Claim hygiene gates

- Keep existing repo-level claim gate behavior:
  - `bun scripts/docs-claim-scan.ts docs/public`
- For each loop iteration where docs are edited, add/update a claim-hygiene check item for the touched rows.
- Safety claims to enforce:
  - no npm-public/deployed claim without explicit proof
  - no remote plugin/public-route proof claimed without command-bound evidence
  - no local-only claims framed as deployed proof

## Docs link checks

- If docs are changed in any loop slice, run docs link checks:
  - `bun scripts/docs-link-check.ts docs/public`
- If docs outside `docs/public` are edited in this loop slice, expand link-check scope to include that subtree in the receipt command list and include the result.
- Any broken local markdown links block final met-gate.

## Expected verification command set for this loop

- `npx goalbuddy board docs/goals/sonicjs-strapi-next-500-loop --once --json`
  - board must serialize correctly and reflect loop truth from `state.yaml`.
- `bun scripts/goalbuddy-candidate-check.ts docs/goals/sonicjs-strapi-next-500-loop/significant-improvements.md`
  - must be updated for 500-target semantics before enforcement (current shared checker is 100-target hardcoded).
- `bun docs/goals/sonicjs-strapi-next-500-loop/check-significant-improvements.ts`
  - mirror checker should require C101..C600 all met and enforce 500 count.
- `bun scripts/docs-claim-scan.ts docs/public` (or scoped docs root used by the tranche if needed)
- `bun scripts/docs-link-check.ts <changed-doc-root>` when docs changed
- `git diff --check` for patch sanity after each auditable state write

## Notes from prior loop behavior

- Prior loop enforces:
  - 100-row completion with `complete=true` only when every row is met.
  - final audit with `full_outcome_complete: true`.
  - `C098` style process proof (`goalbuddy-candidate-check` + schema tests).
- New loop should replicate this pattern with 500-row target and C101..C600 range.
