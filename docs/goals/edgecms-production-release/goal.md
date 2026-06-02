# EdgeCMS Production Release Goal

## Original Request

`[$goalbuddy:goal-prep] write new goal`

Context: prior request was to write a plan to release EdgeCMS to production. The plan artifact is `docs/plans/2026-06-01-production-release-plan.md`.

## Intake Summary

- Input shape: `existing_plan`
- Audience: EdgeCMS release owner and operator.
- Authority: `requested`
- Proof type: `artifact`, `test`, `demo`, `metric`, and `review`
- Completion proof: production release is either completed with recorded deployment evidence and passing smoke checks, or blocked with a receipt proving exactly which external approval, credential, or Cloudflare dependency prevents release.
- Goal oracle: `bun run check:all`, `bun run check:release`, `bun run build`, benchmark gate, staging rehearsal smoke, production deploy evidence, production smoke evidence, and final Judge/PM audit mapping receipts to the release plan.
- Likely misfire: treating a written plan, green local tests, or staging-only deploy as a production release.
- Blind spots considered: dirty working tree, Cloudflare resource placeholders, env-name mismatch, production credentials, D1 backup/rollback, tenant isolation, auth, CORS, queues, R2/KV/Vectorize bindings, and post-deploy monitoring.
- Existing plan facts:
  - Preserve `docs/plans/2026-06-01-production-release-plan.md` as the release execution plan.
  - Current plan status is NO-GO until release candidate scope, Wrangler placeholders, env naming, and release checks are resolved.
  - Production release must include rollback readiness and post-deploy watch.

## Goal Oracle

The PM must keep comparing task receipts to this oracle:

1. Release candidate scope is frozen and intentional.
2. `bun run check:all` passes.
3. `bun run check:release` passes.
4. `bun run build` passes.
5. API benchmark contract passes or any regression is explicitly accepted.
6. Staging rehearsal passes with smoke evidence.
7. Production resource IDs, secrets, migrations, deploy target, rollback target, and D1 restore path are verified.
8. Production deploy either completes and smoke passes, or a task is blocked with exact missing operator dependency.
9. Final Judge/PM audit records `full_outcome_complete: true` only when the original release outcome is proven.

Planning, discovery, or one local green gate is not enough.

## Goal Kind

`existing_plan`

## Current Tranche

Execute the production release plan as far as safely possible. Start by validating the plan against current repo and Cloudflare configuration. Then complete the largest safe verified local work packages needed to turn the plan from NO-GO to GO. Do not deploy to production until release gates, rollback proof, and operator-sensitive prerequisites are satisfied.

If production credentials, Cloudflare access, destructive migration approval, or release-window approval is missing, block that exact task with receipt and keep doing safe local preparation that advances the release.

## Non-Negotiable Constraints

- Do not deploy to production while `bun run check:release` is red.
- Do not deploy to production while `wrangler.toml` still points at placeholder production bindings.
- Do not deploy to production if env names disagree between scripts, docs, CI, migrations, and Wrangler config.
- Do not run destructive rollback, D1 restore, or production migration without explicit release-task authority and rollback readiness.
- Preserve unrelated dirty work; do not revert user changes.
- Keep implementation edits limited to release-critical files selected by Judge.
- Follow `docs/Agentic_Skepticism_Playbook.md` for release/security gates.
- Treat tenant isolation, auth, data loss, edge runtime, cost, latency, and public admin workflows as high-risk surfaces.
- Stop only when final audit proves the full production-release outcome or records a concrete external blocker.

## Board Truth

`docs/goals/edgecms-production-release/state.yaml`

If this charter and `state.yaml` disagree, `state.yaml` wins for task status, active task, receipts, verification freshness, and completion truth.

## Start Command

`/goal Follow docs/goals/edgecms-production-release/goal.md.`
