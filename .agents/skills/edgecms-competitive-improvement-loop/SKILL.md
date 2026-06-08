---
name: edgecms-competitive-improvement-loop
description: Run EdgeCMS competitive improvement loops against SonicJS and Strapi with GoalBuddy-compatible Scout/Judge/Worker/PM receipts, claim hygiene, and evidence-backed learning promotion.
---

# EdgeCMS Competitive Improvement Loop

Use this skill when improving EdgeCMS against open-source CMS competitors, especially:

- `SonicJs-Org/sonicjs`: edge-native Cloudflare CMS adoption, plugin, starter, and performance proof.
- `strapi/strapi`: leading open-source headless CMS with visual content modeling, generated REST/GraphQL APIs, roles/permissions, media library, i18n, draft/publish, plugin system, customizable admin, cloud/onboarding paths, and large ecosystem.

Do not copy competitor stack choices by default. Preserve EdgeCMS's Elysia, Eden, React, Bun, Drizzle, Cloudflare Workers, tenant isolation, public delivery, AI command workflow, and release-check strengths unless the user explicitly changes that constraint.

## Loop

Run as GoalBuddy-compatible loop:

```text
Scout competitor facts -> Judge gap/claim risk -> Worker largest safe slice -> PM receipt -> Memory learning review -> Audit -> repeat
```

Core invariant:

```text
Intent -> Oracle -> Surface -> Loop -> Proof -> Learning
```

## Five-Agent Team Per Step

Each loop step may use a five-agent team when subagents are available. If dedicated GoalBuddy agents are unavailable, the PM runs these roles locally and records that fallback in the receipt.

The default five roles are:

1. SonicJS Scout: read-only map of SonicJS adoption, extension, public delivery, and performance-proof strengths.
2. Strapi Scout: read-only map of Strapi content modeling, generated APIs, roles/permissions, media, i18n, draft/publish, plugin/admin, and ecosystem strengths.
3. EdgeCMS Scout: read-only map of current EdgeCMS code/docs/proof, dirty worktree scope, and reusable differentiators.
4. Judge/Skeptic: read-only ranking, risk challenge, claim hygiene, memory-learning decision, and safe Worker decomposition.
5. Worker/Integrator: bounded implementation for the selected safe slice or disjoint batch.

The five-agent team must be available for every major step:

- discovery step;
- ranking/planning step;
- implementation step;
- verification step;
- memory-learning/final-audit step.

For each step, either dispatch the five roles or explicitly record why PM fallback is used.

Each full loop should target up to 100 significant improvement candidates before Worker execution starts. `Significant` means the candidate would improve adoption, editorial workflow, public delivery, extension safety, media/i18n/draft-publish parity, roles/permissions, performance proof, release proof, or claim hygiene in a way a maintainer or adopter can observe.

Do not pad the list. If fewer than 100 credible significant candidates exist, record `not_enough_evidence` and stop at the actual count instead of inventing weak ideas. If more than 100 are found, Judge keeps the top 100 by impact, evidence strength, reversibility, and verification quality.

Each candidate must include:

- competitor source: `sonicjs | strapi | both | edgecms_internal`;
- improvement title;
- user-visible or operator-visible outcome;
- EdgeCMS files likely touched;
- risk level;
- verification command or manual proof;
- claim hygiene note;
- memory lesson candidate: `none | proposed`.

Judge ranks the candidate set and selects the largest safe useful Worker package. One Worker package can implement multiple candidates only when write scopes are compatible and verification remains clear. Parallel Workers are allowed only when the board proves disjoint `allowed_files` and the user explicitly asked for agent-team execution.

## Scout

Scout is read-only.

Required evidence:

- Current EdgeCMS plan/docs/code touched by the tranche.
- Current competitor facts from primary sources:
  - SonicJS GitHub/docs when SonicJS is in scope.
  - Strapi GitHub/docs when Strapi is in scope.
- Existing EdgeCMS receipts and dirty worktree status.
- `docs/Subagents_Self_Learning_Memory.md` before high-stakes or repeated-loop work.
- Up to 100 significant improvement candidates for the loop, split across SonicJS, Strapi, and EdgeCMS internal evidence where possible.

Scout output must separate:

- competitor strength worth copying;
- competitor stack choice not worth copying;
- EdgeCMS differentiator to preserve;
- local proof available;
- deployed/public proof missing;
- memory lesson candidate.
- the candidate list, capped at 100, and any rejected weak candidates.

## Judge

Judge is read-only and chooses the largest safe useful Worker slice.

Judge must reject:

- overclaiming npm publication, deployed proof, marketplace support, Strapi-level ecosystem maturity, public plugin route safety, or untrusted plugin sandboxing without evidence;
- copying Strapi server/database/plugin assumptions that do not fit Cloudflare Workers;
- declaring completion from docs-only changes when behavior or proof is required;
- promoting memory lessons without concrete evidence.

Judge output must include:

- `decision: approved | blocked | not_complete | complete`;
- `full_outcome_complete: true | false` for audit tasks;
- ranked candidate set with rationale, capped at 100;
- exact Worker objective, `allowed_files`, `verify`, and `stop_if` when more work is needed;
- memory action: `none | propose_lesson | update_self_learning_memory`.

## Worker

Worker may edit only `allowed_files`.

Worker slices should produce one useful observable capability or proof package, such as:

- starter CLI/adoption proof;
- collection/content-model export or validation;
- plugin SDK/trusted-plugin proof;
- public delivery/revalidation proof;
- roles/permissions or tenant-safety proof;
- media/i18n/draft-publish workflow proof;
- performance/release proof;
- comparison docs after behavior is proven.

Every Worker receipt must include:

- changed files;
- implemented candidate ids from the loop candidate list;
- commands run and pass/fail;
- claim hygiene notes;
- memory lesson candidate, if a new reusable rule was discovered.

## Memory And Learning

Memory learning is part of the loop, not an afterthought.

After each Worker or final audit:

1. Identify whether the work revealed a reusable regression class, architecture constraint, or workflow rule.
2. If evidence-backed, update `docs/Subagents_Self_Learning_Memory.md` with a concise lesson using its template.
3. If the lesson is speculative or one-off, record it only in the GoalBuddy task receipt as a candidate, not durable memory.
4. If a prior memory rule was used, cite it in the receipt.

Do not update global Codex memory files unless the user explicitly asks for memory update outside the repo. Repo-local self-learning memory is the durable EdgeCMS learning surface.

## Competitor Axes

Compare EdgeCMS against competitors on these axes:

- onboarding and create-app proof;
- content modeling and schema export;
- generated API and frontend integration;
- roles, permissions, auth, and tenant boundaries;
- media, i18n, draft/publish, scheduling, versioning;
- plugin extension model and safety boundary;
- admin UX and content editor workflow;
- performance, release proof, and deployment story;
- ecosystem and docs claim maturity.

## Completion

Complete only when final PM/Judge audit maps:

- competitor facts used;
- the significant improvement candidates generated for the loop, up to 100, and which were implemented, queued, or rejected;
- EdgeCMS slices completed;
- tests/checks/pack/smoke proof;
- docs claim hygiene;
- memory lessons promoted or explicitly deferred;
- required Worker tasks closed, blocked with reason, or replaced.

Goal status should be `done`, not `complete`, for GoalBuddy v2 state files.
