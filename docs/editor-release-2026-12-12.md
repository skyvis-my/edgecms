# Adaptive editor release · 12 December 2026

[Hosted PR #199](https://github.com/skyvis-my/edgecms-saas/pull/199) merged as [aefb76c](https://github.com/skyvis-my/edgecms-saas/commit/aefb76c5a1b469b8add38c7cc829ceb0a4311dcc). The merge tree matches the [qualified head](https://github.com/skyvis-my/edgecms-saas/commit/839f1e6d6f5f1636864d40e3be58bea66a6cf55a). The [PR check](https://github.com/skyvis-my/edgecms-saas/actions/runs/48957744600/job/150579602929) passed. Main was current and there were no open review threads.

## Findings and decisions

- **High · Duplicate deployments remain enabled.** The release owner explicitly accepted this risk for #199 after passing checks. GitHub remains selected. Cloudflare staging also watches main with no path exclusions and can trigger production. Both providers can upload and activate the same revision. A route error can happen after upload. Neither provider's configuration changed. Reassess this risk for each subsequent release. See [the prior review](admin-release-review-2026-12-12.md).
- **High · Save and publish requests failed validation. Fixed.** The real Elysia boundary rejected the admin's source-only actor with HTTP 422. The [request schema](../edgecms-saas/apps/api/src/commands/command-request.ts) now accepts that shape. The [controller](../edgecms-saas/apps/api/src/commands/commands.controller.ts#L78) supplies the authenticated actor and forces the admin source. Regression tests cover an omitted and a spoofed user ID. Duplicate slugs now return 400 and forbidden actions return 403, keeping these errors out of offline retries.
- **High · A visual overwrite could bypass a newer version. Fixed.** The [workflow](../edgecms-saas/apps/admin/src/features/entries/components/use-entry-workflow.tsx#L343) requires a refresh and reapplication for visual conflicts. It also keeps the submitted form locked through navigation. The mobile persisted test reproduced lost input during the transition and passed after the fix.
- **AI review boundaries.** The [editor checks](../edgecms-saas/apps/api/src/ai/editor-commands.ts#L61) verify draft targets, workspace, versions, fields and locale access. Approval reuses a receipt and preserves untouched fields and translations. Writes are sequential. A race or failure during execution can leave earlier edits in place. Refresh the selection before previewing again. [Operator guidance](../edgecms-saas/docs/public/ai-command-safety.md) covers data sharing and usage limits.

## What changed

The admin groups Home, Content, Media, Publishing and Settings. Recent entry links are scoped to the current account and workspace. The [form](../edgecms-saas/apps/admin/src/features/entries/components/entry-content-fields.tsx) keeps short entries compact, moves secondary metadata alongside articles on wide screens and adds navigation for structured or multilingual content. Publishing and scheduling require explicit decisions.

[Plain text assistance](../edgecms-saas/apps/admin/src/features/ai/components/inline-ai-assist.tsx) supports rewriting, shortening, summarizing, translating and filling a blank title or summary from a named field. Applying a suggestion changes the form under normal save rules. Chat, palette and batch changes share [draft review](../edgecms-saas/apps/admin/src/features/ai/components/ai-command-review.tsx). Selection checks run locally. AI selection editing covers one eligible text field across 2–10 unscheduled drafts.

Only the hosted repository shipped code. The 18 unrelated website files in the shared checkout matched byte for byte before and after updating main. No schema migrations, package version changes, deployment workflow edits or changes to the public repository.

## Qualification

- Pinned Bun 1.4.2 with a frozen install in a clean checkout. `bun run check:agent --scope release` passed both `check:all` and `check:release` for 839f1e6. 5,116 tests passed. The conventional commit, changeset, PRD and delivery checks passed.
- `bun run check:coverage` passed. API lines and functions reached 77.68% and 80.31%. Admin reached 68.63% and 62.07%. Bun emitted no branch counters. All 22 benchmark tests passed.
- The build and bundle gate passed. Initial admin JavaScript was 257 KB gzip against 290 KB. The 4.46 MiB Worker exceeded the 3 MiB warning and stayed within the 5 MiB limit.
- All 60 mocked Chromium tests passed without retries, including 12 accessibility and nine PRD scenarios. Local persisted smoke passed with media upload. A separate 390 px browser run used the real local API for create, immediate edit, reload, publish confirmation and anonymous public read.
- The real AI SDK ran with simulated provider responses against a migrated local database. Tests covered actor attribution, tenant isolation, preserving sibling data, stale revisions and replay. No paid provider request was made. Live model quality and billing remain unverified.
- Before merge, staging Worker `3aa7c2c0-d3e7-4d2e-8a55-07dfb80a07da` served the candidate at 100%. Ten browser/API cases, the dedicated staging viewer sign-in and entry list, restricted dashboard totals, mobile navigation and sign-out passed. Production preflight captured the prior Worker `51367b17-37e3-4857-9572-6e9312106dfd` and a D1 recovery bookmark outside the repository. Neither environment had pending migrations.

## Rollout

- The [GitHub deployment](https://github.com/skyvis-my/edgecms-saas/actions/runs/48958670335) and Cloudflare started from the same main push. The first merged staging Worker `d09dc750-6d33-4a13-bc79-c267b39a98eb` received 100% of traffic. Staging health, readiness, JavaScript and the release header matched. Cloudflare staging build `1b42ff67-390d-4ee0-84e3-82ddd550186f` succeeded and requested production.
- **Medium · Viewer controls.** The dedicated staging viewer could open Create new entry and see Save at 375 px. The page showed Draft and no Publish button. The check returned to the list without making a command or AI request. All 59 [command engine tests](../edgecms-saas/apps/api/src/tests/commands/engine.test.ts#L247) passed again on the merge, including denial of viewer creates. Hide write controls for read-only users based on effective workspace permissions, retaining custom role grants. This is a UI follow-up. No staging write was attempted to test enforcement.
- Cloudflare production build `3383c890-c7d1-46ce-a957-5cad59f19c08` failed **after** activating Worker `29b8bfee-26c0-4ead-a5c5-633787737a72` at 100%. The routes API returned “No access to the specified resource.” Successful trigger updates remained active. Health and readiness passed on the Worker and production domain, the release header matched aefb76c, and the sign-in form rendered at 375 px. No retry or credential change was made. A retry would repeat the deployment without changing the missing permission.
- GitHub completed staging and production successfully. Both the [main CI run](https://github.com/skyvis-my/edgecms-saas/actions/runs/48958670394) and the [deployment run](https://github.com/skyvis-my/edgecms-saas/actions/runs/48958670335) finished green, as did the website staging and provenance jobs.

## Final verification at 09:47 UTC

| Target | Active Worker | Traffic | Activated UTC |
| --- | --- | --- | --- |
| Staging | `11f9cb5a-dd66-495c-8a79-c002135b7644` | 100% | 09:45:02 |
| Production | `c94291a0-bce1-40a0-b613-4eb48f832abb` | 100% | 09:46:26 |

The two most recent deployments per environment all carried the full merge tag. The first production activation at 09:44:24 preceded GitHub's second staging activation. Both Workers reported zero pending migrations, version 0.2.0 and the expected daily 02:00 UTC cron. The production routes for `/cloud`, `/cloud/*` and `/api/*` on edgecms.skyvis.ai pointed to the production Worker.

Health, readiness, revision headers and JavaScript content types passed on both Worker origins and the production domain. The production entry script matched the custom-domain script byte for byte. Each final Worker passed nine browser scenarios with mocked API fixtures and one live API health and revision test. The dedicated staging viewer repeated sign-in, role and workspace verification, entry list, dashboard, mobile create-page navigation and sign-out. No production content was written.

The [production sign-in page](https://edgecms.skyvis.ai/cloud/sign-in) rendered at 375 px with 33 JavaScript assets and no page errors. The earlier redundant preloads remain. All 32 root asset requests that returned 404 had successful equivalents under `/cloud/assets/`. See the [earlier finding](admin-release-review-2026-12-12.md) for the proposed follow-up.

The webhook outbox remained unchanged at zero pending production rows and six staging rows. None of the six had an enabled destination or a delivery record. No rows were deleted or replayed.
