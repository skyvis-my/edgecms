# SonicJS P0-P2 Improvements Goal

## Objective

Improve EdgeCMS against SonicJS until every P0, P1, and P2 improvement in the current SonicJS comparison/parity scope is either implemented and verified, or explicitly deferred with evidence that it is outside the approved tranche.

## Original Request

`improve vs sonicjs, all p0-2 improvements are done`

## Intake Summary

- Input shape: `existing_plan`
- Goal kind: `existing_plan`
- Audience: EdgeCMS maintainers, release reviewers, and future adopters comparing EdgeCMS with SonicJS.
- Authority: `requested`
- Proof type: `review`
- Completion proof: A final Judge/PM audit maps all P0-P2 SonicJS comparison improvements to changed files, receipts, and current verification results, with no required P0-P2 Worker task left queued or active.
- Goal oracle: The live board plus final audit must prove that P0-P2 adoption, plugin SDK, example plugin, public delivery, starter, docs, and safety gaps are done or explicitly non-goals, and that `bun run check:all` plus relevant smoke/targeted checks are green locally.
- Likely misfire: Declaring completion because one parity tranche passed, while P0-P2 items remain undocumented, untested, blocked by local-only evidence, or confused with deferred public plugin route / create-app / npm publishing work.
- Blind spots considered: staging/production proof is separate from local proof; public plugin routes are unsafe until tenant/auth/cache tests exist; SDK publishing should not happen before contract stability; existing dirty tree may include unrelated work.

## Existing Plan Facts

- Prior plan file: `docs/plans/2026-06-07-sonicjs-parity-improvements-implementation-plan.md`
- Comparison file: `docs/comparisons/sonicjs-improvement-roadmap.md`
- Adversarial hypotheses: `docs/testing/2026-06-07-sonicjs-parity-improvements-adversarial-hypotheses.md`
- Public docs path: `docs/public/`
- Starter checklist path: `templates/starter/`
- Plugin SDK path: `packages/plugin-sdk/`
- Example plugins path: `examples/plugins/`
- Known deferred surfaces: public plugin routes, marketplace UI, npm publishing automation, full create-app CLI, third-party untrusted plugin sandboxing, runtime plugin uploads.

## Non-Negotiable Constraints

- Preserve EdgeCMS stack: Elysia, Eden, React, Bun, Drizzle, and Cloudflare Workers.
- Do not copy SonicJS framework choices such as Hono or HTMX admin.
- Preserve tenant isolation, auth boundaries, public delivery contract, content state rules, and Cloudflare Worker safety.
- Do not call local checks deployed proof. Staging/production proof requires explicit remote smoke or release evidence.
- Do not modify unrelated dirty files unless the active Worker task explicitly allows it.
- Do not register public plugin routes until tenant isolation, auth policy, cache behavior, and route-prefix negative tests exist.
- Keep `@edgecms/plugin-sdk` private until publish approval and contract readiness are proven.

## Current Tranche

Audit and complete all P0-P2 SonicJS-relative improvements from the current local parity scope. If the audit finds gaps, activate the largest safe, reversible Worker package with explicit allowed files and verification. Continue until the final audit records `full_outcome_complete: true`.

## Goal Oracle

The goal is complete only when a final Judge or PM receipt confirms all of the following:

- Every P0-P2 item from the SonicJS comparison/parity scope is mapped to done evidence or a justified deferral.
- No active or queued required Worker task remains.
- `bun run check:all` is green from the current worktree.
- Local smoke proof for public delivery is green, or a task is blocked with exact environment reason.
- Public plugin route safety remains deferred/blocking unless the full tenant/auth/cache route-safety suite exists.
- README/public docs/starter do not overclaim `create-edgecms-app`, npm publication, deployed proof, or public plugin route readiness.

## Run Command

```text
/goal Follow docs/goals/sonicjs-p0-p2-improvements/goal.md.
```

## PM Loop

On every `/goal` continuation:

1. Read `goal.md`.
2. Read `state.yaml`; it is board truth.
3. Work only the single active task.
4. Preserve unrelated dirty files.
5. Write compact receipts directly into `state.yaml`; use `notes/` only for long audit details.
6. If Scout/Judge finds a safe required Worker task, queue or activate the largest safe useful slice.
7. Finish only when final audit maps receipts and verification to the original request and records `full_outcome_complete: true`.
