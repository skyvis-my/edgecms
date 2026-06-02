# EdgeCMS Agentic Skepticism Playbook

This playbook defines the critic and self-improvement flow for high-stakes EdgeCMS work. It is adapted for this repo's Cloudflare Worker API, D1/Drizzle persistence, React admin dashboard, AI command workflows, and content publishing surfaces.

## Core Rule

Standard tests are necessary but not enough for high-stakes CMS changes. Before finalizing risky work, stress the change from multiple failure perspectives, record evidence, and block completion on unresolved High severity findings.

Critiques are release gates. They are not idea dumps. Findings must appear before feature ideas, cite concrete evidence, and name residual risk.

## When To Run Critics

Run the skepticism gate when a change touches:

* Auth, sessions, roles, API keys, or tenant boundaries
* Collections, entries, publishing, versioning, migrations, or data deletion
* AI command generation, dry-run previews, or command execution
* Asset upload, R2 object keys, media variants, or public asset URLs
* Cloudflare Worker request handling, D1, KV, R2, Queues, Durable Objects, or Vectorize
* Admin dashboard workflows used to create, publish, localize, import, export, or bulk update content
* CI/CD, release gates, deployment config, or Wrangler bindings

For small low-risk changes, use a lightweight self-review with the same report contract.

## Critic Roster

Use only the critics relevant to the ticket, plus one skeptic/devil's-advocate track for non-trivial work.

| Critic | Blocks on | Minimum evidence |
| --- | --- | --- |
| `product_critic` | User cannot understand next action, publishing state, draft/live distinction, or destructive impact. | Rendered UI text, route/component refs, manual flow note. |
| `security_critic` | Tenant bleed, auth bypass, role confusion, API key exposure, weak audit identity, unsafe AI action execution. | Route/server refs, auth scope refs, negative access case when feasible. |
| `data_critic` | Migration data loss, invalid Drizzle schema drift, missing transaction/rollback thinking, broken version history. | Schema/migration refs, test or migration dry-run result. |
| `edge_perf_critic` | Blocking hot paths, repeated remote reads, missing `waitUntil`, unbounded KV/R2/Queue/Vectorize cost, oversized Worker work, Worker optimization drift from `docs/Cloudflare_Worker_Optimization_Playbook.md`. | Worker/API refs, cache or async reasoning, command output when available. |
| `admin_ux_critic` | Low contrast, overlapping UI, broken mobile layout, inaccessible controls, confusing bulk action affordances. | Screenshot/browser note or component/CSS refs. |
| `ai_safety_critic` | AI command preview mismatch, unsafe dry-run bypass, schema-unsafe generated commands, missing user confirmation. | AI workflow refs, command envelope refs, tests or dry-run proof. |
| `release_critic` | Missing narrow verification, ignored lint/type/test failures, unverified route/build changes, missing deploy-risk note. | Exact commands and exit status. |
| `architecture_critic` | Boundary violations, duplicated contracts, one-off helpers, admin/API contract drift, runtime object persistence drift. | Dependency/file refs, duplication search result. |
| `observability_critic` | Missing audit trail, ambiguous timestamps, dropped background errors, no correlation between admin action and content/edge event. | Schema/event/log refs, API response or test proof. |

## Report Contract

Every critic report must use this structure:

```markdown
# <critic_name> Critique

## Scope
- Target files/routes:
- User-facing workflow:
- Out of scope:

## Blocker Verdict
- Status: PASS | FAIL
- High-severity blockers:
- Medium risks:
- Low risks:

## Evidence
- Source inspected:
- Runtime/browser/API proof:
- Tests or commands:
- Screenshots/receipts:

## Findings
1. [Severity] File/route/function: issue, impact, required fix.

## Regression Checks
- Historical lesson checked:
- Public behavior that would fail if regression returned:

## Top 3 Feature Ideas
1. ...

## Proposed Lesson Learned
* **Incident / Risk**: ...
* **Lesson Learned**: ...
```

Rules:

* Findings come before ideas.
* "No findings" is allowed only after evidence is listed.
* Any High severity issue blocks completion until fixed or explicitly accepted by the user.
* Feature ideas must not enter the active ticket unless the user asks.
* Vague opinions do not count. Cite files, routes, functions, rendered text, command output, or tests.

## Critic Flows

### Flow 1: Lightweight Self-Critique

Use for small, low-risk changes.

1. Identify changed surface and likely failure class.
2. Pick one relevant critic from the roster.
3. Inspect source and narrow verification result.
4. Write one compact report using the report contract.
5. Fix blockers or record out-of-scope follow-up.

Minimum output: one critic report in the final work notes or a local `brain/<ticket>/critiques/` file when the ticket already uses a brain folder.

### Flow 2: High-Stakes Multi-Critic Gate

Use for auth, tenant isolation, publishing, AI command execution, migrations, Worker hot paths, deployment, or destructive admin actions.

1. Define scope: target files, user workflow, allowed areas, out-of-scope areas, verification plan.
2. Load `docs/Subagents_Self_Learning_Memory.md`.
3. Write adversarial hypotheses for the changed surface.
4. Dispatch relevant critics plus one skeptic/devil's-advocate critic.
5. Each critic files an independent report using the report contract.
6. A `ceo_reviewer` consolidates reports into PASS/FAIL, resolves conflicts, rejects scope creep, and lists required fixes.
7. Fix every High severity blocker unless the user explicitly accepts the risk.
8. Re-run narrow verification and update the report evidence.
9. Promote durable lessons into the self-learning memory only when evidence-backed.

Minimum output: critique bundle, final go/no-go, commands run, unresolved risks, and follow-up tickets.

### Flow 2A: Cloudflare Worker Optimization Gate

Use before changing Worker request handling, D1/KV/R2/Queue/Vectorize usage, cache behavior, or background jobs.

1. Read `docs/Cloudflare_Worker_Optimization_Playbook.md`.
2. Identify whether the changed code is request-critical, background-only, admin-only, or deployment-only.
3. Run `edge_perf_critic` for latency/cost hot-path risks.
4. Run `security_critic` when caching, auth, tenant IDs, signed URLs, AI commands, or public assets are involved.
5. Run `data_critic` when D1, migrations, content state, or version history are involved.
6. Run `release_critic` to verify narrow tests, typecheck/build, and any required Wrangler/local smoke.
7. Block changes that optimize by weakening auth, tenant isolation, signature checks, validation, audit logs, or correctness.

Minimum output: optimization target, expected effect, changed hot path, correctness guard, verification command, and residual cost/latency risk.

### Flow 3: Adversarial TDD Flow

Use when a bug or risky behavior can be expressed as public behavior.

1. Write hypotheses in `docs/adversarial-hypotheses/<surface>-<YYYY-MM-DD>.md`.
2. Pick the highest-value hypothesis.
3. Add one failing test that proves the public behavior is broken.
4. Implement the smallest fix.
5. Run the focused test until green.
6. Decide whether the next hypothesis still justifies another red/green slice.

Do not batch many speculative tests before the first red/green proof.

### Flow 4: Public/Admin Copy Gate

Use for public docs, admin workflows, reports, onboarding, status-like pages, and destructive-action UI.

1. Inspect rendered text when feasible, not only source constants.
2. Run forbidden-claim scan adjusted to the ticket.
3. Check titles, labels, CTAs, empty states, error text, and confirmation copy.
4. Block unsupported trust/security/compliance claims, vague CTAs, implementation jargon, and ambiguous draft/live/published wording.
5. Re-check rendered output after fixes.

Minimum output: rendered route or component inspected, scan command, copy findings, and replacements.

### Flow 5: Post-Fix Self-Improvement

Use after any critic catches a real regression class.

1. Add `Proposed Lesson Learned` to the critic report.
2. Include incident/risk, actionable lesson, evidence, and surface.
3. Promote to `docs/Subagents_Self_Learning_Memory.md` only if reusable.
4. Add a regression test or follow-up ticket when the lesson cannot be enforced immediately.

## Self-Improvement Flow

Before risky edits:

1. Read `docs/Subagents_Self_Learning_Memory.md`.
2. Read repo-specific docs linked from `AGENTS.md`.
3. Write adversarial hypotheses for the changed surface in `docs/adversarial-hypotheses/`.
4. Pick one hypothesis, write one failing public-behavior test, then make it pass.

After review:

1. Add any new regression class to the critique report under `Proposed Lesson Learned`.
2. Promote durable lessons into `docs/Subagents_Self_Learning_Memory.md` only when they are concrete, reusable, and evidence-backed.
3. Add follow-up tickets for valid findings outside the active scope instead of silently expanding the change.

## Public/Admin Copy Gate

For admin workflows, public docs, onboarding, reports, and status-like screens, inspect rendered text when feasible. Block:

* Internal implementation language exposed as user guidance.
* Unsupported security, compliance, uptime, or performance claims.
* Generic CTA labels when a concrete action is available.
* Ambiguous destructive-action copy.
* Draft/live/published wording that could cause accidental content release.

Minimum useful checks:

```shell
rg -n "enterprise-grade|guaranteed|99\\.99|seamless|unlock|magic|AI-powered" apps docs
bun run lint
bun run build
```

Adjust checks to the ticket. If a check cannot run, report why and state remaining risk.
