# SonicJS And Strapi Next 500 Improvement Loop

Started: 2026-06-08

Goal: generate candidates C101-C600, then run 10-improvement Worker batches until 500 additional significant EdgeCMS improvements are `status=met` with direct evidence.

Previous proof: `docs/goals/sonicjs-differentiator-loop/` is the completed C001-C100 historical loop. Do not rewrite it for this next-500 loop.

## Oracle

`Intent -> Oracle -> Surface -> Loop -> Proof -> Learning`

This goal is done only when:

- `significant-improvements.md` contains exactly 500 candidate rows, IDs C101-C600.
- All 500 rows have `status=met`.
- Queued/proposed/blocked counts are 0.
- Every met row has direct evidence in its verification field or a batch receipt under `notes/`.
- `state.yaml` has `goal.status: done`, `active_task: null`, and final PM/Judge audit `full_outcome_complete: true`.
- No docs or receipts overclaim npm publish, deployed proof, marketplace support, public plugin routes, Strapi-level parity, or untrusted plugin sandboxing.

## Loop

Every batch uses subagent delegation, then main-thread integration:

1. SonicJS Scout -> competitor facts and adoption/plugin/performance angles.
2. Strapi Scout -> modeling/API/RBAC/media/i18n/editorial/plugin ecosystem angles.
3. EdgeCMS Scout -> current proof, gaps, dirty worktree, differentiators.
4. Judge/Skeptic -> approve exactly 10 compatible candidates where possible.
5. Worker/Integrator -> implement smallest safe proof for selected 10.
6. Verification/Auditor -> run focused tests/checks and candidate checker.
7. Memory/Learning Reviewer -> promote only evidence-backed reusable lessons.

Main thread only coordinates, reviews receipts, applies final flat-file edits, and runs verification.

## Scope Rules

- Flat files only for planning state.
- Batch size: 10 improvements at a time where possible.
- Do not pad weak candidates. If fewer than 500 credible candidates exist, record `not_enough_evidence` with exact count and stop.
- Never perform npm publish, deployed proof, destructive import apply, public plugin route enablement, or production migration without explicit user approval.
- High-risk rows need tested behavior or explicit safety gates.
- Docs-only rows can be met only when they improve adopter/operator/maintainer proof, claim hygiene, release proof, or learning workflow in a directly verifiable way.

## First Batch

C101-C110 are the setup/proof batch for this next-500 loop:

- next-500 charter;
- 500-row candidate ledger;
- strict candidate checker;
- state receipt schema;
- required subagent receipt files;
- claim hygiene gate;
- memory-learning gate;
- prior C001-C100 preservation note;
- 10-at-a-time batch policy;
- not-enough-evidence stop rule.

These rows are met by this directory's files and setup receipts. C111-C600 remain proposed until future Worker batches implement and verify them.
