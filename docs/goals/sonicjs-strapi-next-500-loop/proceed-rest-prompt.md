# Proceed SonicJS Strapi Next 500 Loop From T015

Repo: `/Users/nanfengcheong/Projects/edgecms`

Use repo skill:

```text
.agents/skills/edgecms-competitive-improvement-loop/SKILL.md
```

Loop path:

```text
docs/goals/sonicjs-strapi-next-500-loop/
```

## Current Checkpoint

- Branch: `main`
- Upstream: `origin/main`
- Last known pushed commit before current uncommitted work: `1c8ddb9 Advance SonicJS Strapi loop batches`
- Current checker:

```json
{"total":500,"met":140,"queued":0,"proposed":360,"blocked":0,"missingIds":[],"badRows":[],"forbiddenMatches":[],"complete":false}
```

- Latest completed batch: `T014`, `C331-C340`
- Current active task: `T015`
- Next likely candidate window: start from `C341`
- Current `state.yaml` should have:
  - `active_task: T015`
  - `counts.met: 140`
  - `counts.proposed: 360`
  - `counts.complete: false`

## Current Dirty Worktree

Do not assume current T014 work is committed. Inspect real git state first.

Expected current tracked/untracked T014-owned changes include:

- `docs/comparisons/sonicjs-improvement-roadmap.md`
- `docs/goals/sonicjs-strapi-next-500-loop/significant-improvements.md`
- `docs/goals/sonicjs-strapi-next-500-loop/state.yaml`
- `docs/goals/sonicjs-strapi-next-500-loop/notes/*C331-C340-2026-06-09.md`
- `docs/public/README.md`
- `docs/public/agent-repo-map.md`
- `docs/public/operations-security.md`
- `docs/public/public-api.md`
- `docs/public/quickstart.md`
- `scripts/docs-claim-scan.ts`
- `scripts/docs-quality.test.ts`
- `scripts/goalbuddy-candidate-check.ts`
- `scripts/goalbuddy-candidate-check.test.ts`
- `scripts/seed-smoke-db.test.ts`
- `templates/starter/scripts/seed.ts`

Unrelated untracked path exists and must be left alone unless user explicitly asks:

```text
docs/goals/sonicjs-differentiator-loop/
```

Prompt/source artifact may also be untracked:

```text
docs/goals/sonicjs-strapi-next-500-loop/continue-20-agent-team-prompt.md
docs/goals/sonicjs-strapi-next-500-loop/proceed-rest-prompt.md
```

## Objective

Continue until all `C101-C600` rows are met.

Final done gate:

- all 500 rows are `met`
- checker returns `complete=true`
- `state.yaml` has `goal.status: done`
- `state.yaml` has `active_task: null`
- final audit records `full_outcome_complete: true`

Do not mark final done before every gate above is true.

## Hard Rules

- Batch size: exactly 10 compatible improvements per batch where possible.
- Leave unrelated dirty/untracked worktree changes intact.
- No npm publish.
- No deployed proof claim without actual deployed receipt.
- No destructive import apply.
- No public plugin route enablement.
- No production migration.
- No production backup/export proof claim without actual operator receipt.
- No Strapi-level parity, marketplace, GraphQL parity, full OpenAPI generation, or untrusted sandboxing claim without direct proof.
- No production cache, Cloudflare Images, public private-asset route, generated RBAC UI, browser token, or remote perf proof claim unless direct proof exists.
- Use local schema/docs/tests proof honestly. State local proof only when proof is local.
- Do not claim final completion until the final done gate passes.

## Required Checks After Each Batch

Run all applicable checks before marking rows met:

```bash
/Users/nanfengcheong/.bun/bin/bun docs/goals/sonicjs-strapi-next-500-loop/check-significant-improvements.ts
```

Run focused tests/checks for changed surface.

If docs changed:

```bash
PATH=/Users/nanfengcheong/.bun/bin:$PATH /Users/nanfengcheong/.bun/bin/bun run check:docs
```

Always run:

```bash
git diff --check
```

After metadata edits, run checker and `git diff --check` again.

## 20-Agent Team

Use one PM/main integrator plus 20 agents. Keep agents bounded and avoid overlapping writes.

1. PM / Main Integrator: owns state, ledger, final edits, verification, commit discipline.
2. Spark Agent: fast mechanical scout/verifier for row extraction, checker totals, receipt completeness, and repeated command summaries.
3. SonicJS Scout A: competitor facts for current 10 rows.
4. SonicJS Scout B: challenge SonicJS facts and overclaim risk.
5. Strapi Scout A: competitor facts for current 10 rows.
6. Strapi Scout B: challenge Strapi facts and parity risk.
7. EdgeCMS Scout A: current local proof/code/docs for current 10 rows.
8. EdgeCMS Scout B: dirty worktree and existing test/proof map for current 10 rows.
9. Judge / Skeptic A: approve/block selected 10-row package and allowed files.
10. Judge / Skeptic B: adversarial challenge for claim hygiene, duplicate proof, and unsafe scope.
11. Worker A: schema/package contracts only.
12. Worker B: docs/examples only.
13. Worker C: API/runtime tests only, only when Judge approves.
14. Worker D: admin UI tests only, only when Judge approves.
15. Verification Auditor A: focused tests.
16. Verification Auditor B: loop checker, docs check, diff check.
17. Memory Learning Reviewer: decide whether repo-local memory lesson is evidence-backed.
18. Receipt Writer: role notes for Scout/Judge/Worker/Auditor/Memory.
19. State/Ledger Auditor: validates `state.yaml` and `significant-improvements.md` counts/IDs/statuses.
20. Git Hygiene Auditor: staged scope, unrelated dirt, final status, commit/push readiness.

Use subagents when available. If a role cannot be spawned, record PM fallback in the receipt.

## Per-Batch Workflow

For each batch:

1. Read current `state.yaml` and `significant-improvements.md`.
2. Select exactly 10 compatible proposed rows, starting from active task candidate range.
3. Run Scouts and Judges before edits.
4. Judge must set:
   - selected candidate IDs
   - allowed files
   - verify commands
   - stop-if conditions
   - claim hygiene language
5. Worker edits only allowed files.
6. Run focused tests and required checks.
7. Mark selected rows `met` only after proof passes.
8. Add seven-role notes under:

```text
docs/goals/sonicjs-strapi-next-500-loop/notes/
```

9. Update `state.yaml`:
   - completed task status `done`
   - implemented candidate IDs
   - receipt links
   - latest results
   - `counts.met += 10`
   - `counts.proposed -= 10`
   - `complete: false` until final batch
   - next active task
10. Run checker again after metadata edits.
11. Continue to next batch until final done gate is satisfied.

## Current Next Batch: T015

Start from `C341-C350` unless Judge rejects compatibility or proof quality.

Expected candidate rows:

- `C341` AI command safety examples 4
- `C342` AI review audit trail 4
- `C343` Release workflow docs 4
- `C344` Live preview docs 4
- `C345` Security headers contract 4
- `C346` Admin onboarding checklist 4
- `C347` Content model empty state 4
- `C348` Publish checklist contract 4
- `C349` Autosave conflict warning 4
- `C350` Data portability roadmap 4

High-risk notes:

- `C341-C342`: no autonomous execution or unreviewed mutation claim.
- `C343`: no Strapi Releases parity claim.
- `C344`: no public draft route claim.
- `C345`: no route rollout/security-header production claim until tests prove shipped behavior.
- `C348-C349`: contract/UI proof only; no full autosave claim.
- `C350`: roadmap only; no destructive import apply or data-portability parity claim.

## Commit / Push Rule

Commit and push only when user asks or when run requires checkpointing.

Before commit:

```bash
git status --short
git diff --cached --stat
/Users/nanfengcheong/.bun/bin/bun docs/goals/sonicjs-strapi-next-500-loop/check-significant-improvements.ts
git diff --check
```

Commit only staged task files. Leave unrelated untracked files alone.
