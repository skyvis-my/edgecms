# Continue SonicJS Strapi Next 500 Loop With 20-Agent Team

Repo: `/Users/nanfengcheong/Projects/edgecms`

Use repo skill:

```text
.agents/skills/edgecms-competitive-improvement-loop/SKILL.md
```

Loop path:

```text
docs/goals/sonicjs-strapi-next-500-loop/
```

Current known state after commit/push:

- Branch: `main`
- Upstream: `origin/main`
- Latest pushed commit: `1c8ddb9 Advance SonicJS Strapi loop batches`
- Checker last known: `total=500, met=130, queued=0, proposed=370, blocked=0, complete=false`
- Latest completed batch: `T013`, `C321-C330`
- Active task should be `T014`
- Next likely candidate window: start from `C331`
- Unrelated untracked dir exists and must be left alone unless user explicitly asks: `docs/goals/sonicjs-differentiator-loop/`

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
- No Strapi-level parity, marketplace, or untrusted sandboxing claim without direct proof.
- No production cache, Cloudflare Images, public private-asset route, generated RBAC UI, browser token, or remote perf proof claim unless direct proof exists.
- Use local schema/docs/tests proof honestly. State local proof only when proof is local.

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

## Commit / Push Rule

Commit and push only when user asks or when run requires checkpointing. Before commit:

```bash
git status --short
git diff --cached --stat
/Users/nanfengcheong/.bun/bin/bun docs/goals/sonicjs-strapi-next-500-loop/check-significant-improvements.ts
git diff --check
```

Commit only staged task files. Leave unrelated untracked files alone.
