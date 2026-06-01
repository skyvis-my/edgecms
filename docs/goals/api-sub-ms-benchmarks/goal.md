# API Sub-Millisecond In-Process Benchmarks

## Objective

Create a local benchmark-backed optimization goal for EdgeCMS API handlers so the in-process service/controller hot paths for all API routes can be measured and driven toward a less-than-1ms target without weakening auth, tenant scope, validation, or response shape.

## Original Request

`target all apis duration is less than 1ms, with local tests benchmarks`

## Intake Summary

- Input shape: `specific`
- Audience: EdgeCMS API maintainers and release reviewers
- Authority: `requested`
- Proof type: `metric`
- Completion proof: Local benchmark/test receipts show the agreed in-process API hot-path budget is under 1ms for the included API route set, with final audit confirming no auth, tenant, validation, or response-shape regressions.
- Goal oracle: A local in-process API benchmark suite that reports per-route/service hot-path durations and fails or flags any measured target above 1ms according to the benchmark contract approved by Judge.
- Likely misfire: Optimizing a narrow helper or mocked happy path and claiming all APIs are under 1ms while real route coverage, auth/tenant scope, D1/KV work, or response shape is unverified.
- Blind spots considered: Full local HTTP latency may not be realistically under 1ms; in-process benchmark noise must be controlled with warmup and repeated samples; DB/KV mocks can hide real binding cost; optimizing by bypassing auth or tenant checks is forbidden.
- Existing plan facts: User selected `In-process handler budget` as the target; benchmarks must be local tests.

## Goal Oracle

The oracle for this goal is:

`A local in-process API benchmark suite with route/service inventory coverage, repeated-sample timing, and receipts proving every included API hot path is below 1ms or explicitly blocked/deferred by Judge with evidence.`

The PM must keep comparing task receipts to this oracle. Planning, discovery, a passing tiny slice, or a clean-looking board is not enough. The goal finishes only when a final Judge/PM audit maps receipts and verification back to this oracle and records `full_outcome_complete: true`.

## Goal Kind

`specific`

## Current Tranche

Discover the API route inventory and existing verification surface, define a safe in-process benchmark contract, implement local benchmark tests, then optimize the highest-cost API hot paths in successive bounded Worker packages until the oracle is satisfied or a specific route class is blocked with evidence.

## Non-Negotiable Constraints

- Do not change admin UI, migrations, or unrelated product behavior unless a later active Worker task explicitly allows it.
- Do not weaken auth, tenant scope, validation, response envelopes, content state rules, auditability, or API contract shape to hit timing targets.
- Benchmarks must be local and reproducible enough for CI/local development use.
- Use in-process handler/service budgets, not full local HTTP latency, unless the board is explicitly changed by Judge/PM.
- Preserve user and unrelated dirty-tree changes.
- Follow EdgeCMS high-stakes Worker optimization gates for route, D1, KV, tenant, auth, and release risks.

## Stop Rule

Stop only when a final audit proves the full original outcome is complete.

Do not stop after planning, discovery, or Judge selection if a safe Worker task can be activated.

Do not stop after a single verified Worker package when broader API benchmark coverage still has safe local follow-up work.

Do not create one Worker/Judge pair per route by default. Put repeated same-shape benchmark or optimization work into coherent packages and review the package as a whole.

## Slice Sizing

Safe means bounded, explicit, verified, and reversible. It does not mean tiny.

A good task is the largest safe useful slice: one benchmark harness, one route-family optimization package, or one shared hot-path fix with tests.

Tiny tasks are allowed only when risk, unknown scope, or failing verification makes a larger package unsafe.

## Canonical Board

Machine truth lives at:

`docs/goals/api-sub-ms-benchmarks/state.yaml`

If this charter and `state.yaml` disagree, `state.yaml` wins for task status, active task, receipts, verification freshness, and completion truth.

## Run Command

```text
/goal Follow docs/goals/api-sub-ms-benchmarks/goal.md.
```

## PM Loop

On every `/goal` continuation:

1. Read this charter.
2. Read `state.yaml`.
3. Run the bundled GoalBuddy update checker when available and mention a newer version without blocking.
4. Re-check the intake: original request, input shape, authority, proof, blind spots, existing plan facts, and likely misfire.
5. Work only on the active board task.
6. Assign Scout, Judge, Worker, or PM according to the task.
7. Write a compact task receipt.
8. Update the board.
9. If safe local work remains, choose the next largest reversible Worker package and continue unless blocked.
10. Review at phase, risk, rejected-verification, ambiguity, or final-completion boundaries.
11. Finish only with a Judge/PM audit receipt that maps receipts and verification back to the original user outcome and records `full_outcome_complete: true`.
