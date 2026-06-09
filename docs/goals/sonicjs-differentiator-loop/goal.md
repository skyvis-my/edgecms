# SonicJS Differentiator Loop Goal

## Objective

Run EdgeCMS's competitive improvement work as a GoalBuddy-compatible loop: compare against SonicJS and Strapi, preserve the current implementation plan, execute the largest safe verified slice, record receipts, promote evidence-backed learning, audit against the oracle, then repeat until 100 significant improvements are met and verified or a real blocker remains.

## Original Request

`make the flow as a loop, + compatible with goal prep skill then run goal autonomously`

## Intake Summary

- Input shape: `existing_plan`
- Goal kind: `existing_plan`
- Audience: EdgeCMS maintainers, release reviewers, and future adopters comparing EdgeCMS with SonicJS.
- Authority: `requested`
- Proof type: `test | artifact | review`
- Completion proof: A final PM/Judge audit maps competitor facts, the 100-row significant improvement ledger, implementation receipts, changed files, focused tests, package proof, docs claim scan, memory-learning actions, and dirty diff to 100 verified `met` rows.
- Goal oracle: `Intent -> Oracle -> Surface -> Loop -> Proof -> Learning`; state remains incomplete until `docs/goals/sonicjs-differentiator-loop/significant-improvements.md` has 100 significant rows with `status=met`, each backed by receipt evidence, and final audit records `full_outcome_complete: true`.
- Likely misfire: Treating plan creation, candidate listing, or one green focused test as completion while most significant improvements remain queued/proposed/blocked.
- Blind spots considered: existing dirty files include unrelated user work; local proof is not deployed proof; package dry-run is not npm publication; public plugin routes remain high-risk; Strapi's Node/database/plugin ecosystem should not be copied into EdgeCMS without Cloudflare Worker fit.

## Existing Plan Facts

- Implementation plan: `docs/plans/2026-06-08-sonicjs-differentiator-tranche-implementation-plan.md`
- Hypotheses: `docs/testing/2026-06-08-sonicjs-differentiator-tranche-adversarial-hypotheses.md`
- Comparison roadmap: `docs/comparisons/sonicjs-improvement-roadmap.md`
- Significant improvement ledger: `docs/goals/sonicjs-differentiator-loop/significant-improvements.md`
- Competitor source: `https://github.com/SonicJs-Org/sonicjs`
- Competitor source: `https://github.com/strapi/strapi`
- Skill: `.agents/skills/edgecms-competitive-improvement-loop/SKILL.md`
- Self-learning memory: `docs/Subagents_Self_Learning_Memory.md`
- Public docs: `docs/public/quickstart.md`
- Admin collection export files: `apps/admin/src/features/collections/components/collection-config-export.ts`, `apps/admin/src/features/collections/components/collection-form.tsx`
- Starter CLI files: `packages/create-app/package.json`, `packages/create-app/src/index.ts`, `packages/create-app/scripts/prepare-pack.ts`

## Non-Negotiable Constraints

- Preserve EdgeCMS stack: Elysia, Eden, React, Bun, Drizzle, Cloudflare Workers.
- Do not publish packages to npm in this tranche.
- Do not add public plugin routes or untrusted runtime plugins.
- Do not copy Strapi's Node/server/database/plugin assumptions unless Cloudflare Worker fit is proven.
- Preserve unrelated dirty files.
- Keep local proof separate from deployed proof.
- Worker edits must stay inside `allowed_files`.

## Loop Contract

Each iteration follows:

```text
Scout competitor evidence -> Judge chooses largest safe Worker slice -> Worker implements/verifies -> PM records receipt -> Memory learning review -> Judge/PM audits oracle -> repeat
```

Each major loop step uses a five-agent team when available:

1. SonicJS Scout
2. Strapi Scout
3. EdgeCMS Scout
4. Judge/Skeptic
5. Worker/Integrator

The five-agent team applies per step: discovery, ranking/planning, implementation, verification, and memory-learning/final audit. If agents are unavailable, PM fallback must explicitly record that it emulated the five roles.

Before Worker execution, the team should produce up to 100 significant improvement candidates with source, outcome, likely files, risk, verification, claim hygiene, and memory-learning note. Judge ranks the candidate set and selects the largest safe useful Worker package. A Worker package may implement multiple candidates only when write scopes and verification remain coherent. Do not pad to 100; if fewer credible significant candidates exist, record `not_enough_evidence`.

The PM may skip Scout/Judge only when the implementation plan and latest receipts already provide enough evidence for the next safe task. Planning is not completion. Completion requires a final audit receipt with `full_outcome_complete: true`.

## Current Tranche

Continue the SonicJS/Strapi differentiator loop until all 100 significant improvements in the ledger are met:

1. Starter CLI packaging proof is honest and dry-packable without npm publication.
2. Admin collection config export exists, copies current form values, includes locale metadata, and has deterministic tests.
3. Public docs avoid npm/deploy overclaims and document local Developer Export proof.
4. Public plugin routes remain deferred by scope.
5. Competitive-loop skill includes both SonicJS and Strapi, plus memory/learning promotion rules.
6. The significant improvement ledger contains exactly 100 credible rows with source, outcome, files, risk, verification, and claim hygiene.
7. The board stays active while fewer than 100 rows are `met`; queued/proposed/blocked rows prevent completion.

## Goal Oracle

The goal is complete only when all are true:

- `docs/goals/sonicjs-differentiator-loop/significant-improvements.md` contains exactly 100 significant improvement rows.
- All 100 rows have `status=met`.
- Every `met` row has direct verification evidence in `state.yaml` receipts or linked artifacts.
- Blocked rows are either unblocked and met or explicitly removed/replaced by a credible significant improvement.

- `bun test packages/create-app` passes.
- `bun run --filter create-edgecms-app typecheck` passes.
- `npm pack --dry-run` for `packages/create-app` includes `templates/starter/**` and excludes package tests.
- Admin collection export focused tests pass.
- `bun run --filter edgecms-admin typecheck` passes.
- Docs scan shows create-app remains private/not published and Developer Export is documented.
- Repo-local self-learning memory records any evidence-backed competitive-loop lesson.
- Skill/board references include Strapi without overclaiming Strapi parity.
- Future active loops can dispatch the five-agent team per step and generate up to 100 significant improvement candidates before Worker execution.
- `git diff --check` passes.
- Final receipt confirms no required Worker task remains and the met count is 100/100.

## Run Command

```text
/goal Follow docs/goals/sonicjs-differentiator-loop/goal.md.
```

## PM Continuation Rules

1. Read `state.yaml`; it is board truth.
2. Work exactly one active task.
3. If active task completes, write receipt before selecting next task.
4. For a new loop, dispatch or locally emulate the five-agent team per step and produce up to 100 significant improvement candidates.
5. If audit says not complete or the met count is below 100, queue/activate the largest safe Worker task.
6. If a task is blocked, record blocker and continue with safe local work.
7. Promote evidence-backed lessons to `docs/Subagents_Self_Learning_Memory.md`; keep speculative lessons in receipts only.
8. Complete only after final audit proves the oracle and 100/100 significant improvements are met.
