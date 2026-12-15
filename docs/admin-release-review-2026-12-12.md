# Hosted admin review · 12 December 2026

**Production verified at 08:16 UTC.** [Admin sign-in](https://edgecms.skyvis.ai/cloud/sign-in) and the production API are live on `fbdb5e4`. GitHub Actions completed the rollout after Cloudflare’s duplicate production job failed during route configuration. The owner approved [hosted PR #198](https://github.com/skyvis-my/edgecms-saas/pull/198) for production after passing checks, explicitly accepting the duplicate deployment risk for this release. Shared GitHub and Cloudflare settings remain unchanged.

## Findings in release order

1. **High · Two pipelines can promote the same push.** The GitHub repository variable `EDGECMS_RELEASE_PROVIDER` is `github`. The [Actions workflow](../edgecms-saas/.github/workflows/deploy-staging.yml#L38) therefore runs on matching main pushes and [promotes after live revision verification](../edgecms-saas/.github/workflows/deploy-staging.yml#L95). Cloudflare also has a staging trigger on main with no excluded paths. Its [local deployment script](../edgecms-saas/scripts/deploy-hosted-local.sh#L103) checks the revision, runs browser tests, then requests production via a hook. The production Cloudflare trigger excludes all direct push paths. Both environments recorded two consecutive Worker versions tagged `c8e4a62`. The first production deploy preceded the second staging deploy. See the [previous deployment handoff](cloud-cost-handoff.md) for the route permission error. The release owner explicitly accepted this risk for PR #198. It remains open for future releases. Neither provider was disabled or reconfigured. GitHub’s current revision check alone does not exercise a signed-in workspace. A future release decision must account for both promotion paths.
2. **High · Webhook state updates failed. Fixed in PR #198.** The [outbox update](../edgecms-saas/apps/api/src/webhooks/outbox.repository.ts#L184) detached Drizzle’s update method from its database. The local Worker repeated the same failed event, and the [migrated SQLite regression](../edgecms-saas/apps/api/src/tests/webhooks/outbox.repository.test.ts#L68) reproduced the missing session. A successful enqueue could remain eligible for redelivery. The fix keeps the database receiver and requires the event ID predicate for every update. A second tenant’s event stays untouched. Two post-fix local runs left all eight local records sent with one recorded attempt apiece. External delivery remains unverified.
3. **High · Rate-limit counters could fail to persist. Fixed in PR #198.** KV rejected a 59-second expiry during local sign-in and dashboard navigation. [Bucket storage](../edgecms-saas/apps/api/src/cache/rate-limit.ts#L9) now retains the key for at least 60 seconds. The existing reset timestamp still controls enforcement. The [regression](../edgecms-saas/apps/api/src/tests/auth/rate-limit.middleware.test.ts#L110) covers the last allowed request, denial after clearing local memory and reset at the original boundary. Two post-fix browser runs showed neither failure. This does not establish globally atomic rate limiting.
4. **High · Setup could point to the wrong workspace. Fixed in PR #198.** The global dashboard used the tenant with the most members to build links. The [controller](../edgecms-saas/apps/api/src/system/system.controller.ts#L23) returns an aggregate to an unscoped super-admin and the global partition to other unscoped users. The [repository](../edgecms-saas/apps/api/src/system/system.repository.ts#L51) always counts only global media for unscoped requests. Neither response establishes progress for a particular workspace. The [dashboard](../edgecms-saas/apps/admin/src/features/dashboard/dashboard-page.tsx#L40) now requires explicit selection for setup, keys reads by tenant ID and slug, pins the URL and credential scope, and rejects mismatched results. No server authorization changes. The two-workspace regression covers different member counts and a mismatched response.
5. **Medium · False readiness and false public verification. Fixed in PR #198.** Five OK results and a missing binding previously scored 92/100 and showed “Production ready”. The [Worker](../edgecms-saas/apps/api/src/health.ts#L197) probes D1, KV and R2 but checks only for the presence of some other bindings. The [health panel](../edgecms-saas/apps/admin/src/features/dashboard/components/service-matrix-card.tsx#L38) now leads with flagged services, labels presence checks and records the sample time. The [checklist](../edgecms-saas/apps/admin/src/features/dashboard/components/onboarding-checklist-card.tsx#L73) now requires a matching collection and a real entry from an anonymous public GET. Publication alone and empty responses no longer complete the step.
6. **Medium · Permission denials looked like outages. Fixed in PR #198.** On staging, the dedicated viewer could read collections but received HTTP 403 for both global and workspace totals. An explicit tenant token produced the same result. The [policy](../edgecms-saas/apps/api/src/abac/casl-ability.ts#L136) grants no general tenant administration permission to viewers. A generic retry banner could also keep stale totals on screen after a denial. The [dashboard regression](../edgecms-saas/apps/admin/src/features/dashboard/dashboard-page.test.tsx#L92) verifies that a forbidden refresh clears the prior results, hides setup and webhook actions, and preserves collection navigation. Authorization is unchanged.
7. **Medium · Weak response typing. Mitigated for the dashboard.** At review time, the admin contract shim declared a bare Elysia instance. The hosted admin now has [compile-time contract checks](../edgecms-saas/apps/admin/src/types/eden-contract.check.ts). A malformed response crashed the new metrics in a regression test. The dashboard now validates counts and collection summaries with Zod and offers a single retry per failed request.
8. **Low · Test environment drift.** The [external runtime consumer](../edgecms-saas/packages/runtime/src/__tests__/packed-consumer.test.ts) invokes `bunx tsc` outside the workspace. The local cache chose TypeScript 5.5.4. The same test passed with the workspace compiler 5.9.3 available in the temporary parent. Pin the compiler in the consumer harness in a separate change.
9. **Medium · Redundant module preloads on the production domain.** Before the merge reached production, a fresh Chromium session on `/cloud/sign-in` sent 32 module preload requests to `/assets/` that returned 404. Every matching script loaded under `/cloud/assets/` and the form rendered without browser exceptions. The [Worker rewrite](../edgecms-saas/apps/api/src/main.ts#L145) handles HTML, while [Vite](../edgecms-saas/apps/admin/vite.config.ts#L132) targets the domain root. Follow up by resolving dynamic preloads relative to the module, then test sign-in and lazy navigation at both mounts. Keep the website’s root asset routes intact.

## Source and scope

- Hosted release base [c8e4a62](https://github.com/skyvis-my/edgecms-saas/commit/c8e4a62eb7becfa66e3d444dfca8aaa85c17156f). At review time the shared SaaS checkout was on `perf/worker-query-cost` at `8483b32`, with the same tracked Git tree as hosted main before local edits. The 12-file admin and API diff was tested separately on hosted main. After the merge the shared checkout moved to `main`. The 14 tracked website edits and four untracked files were excluded and checked byte for byte.
- Public main `9fd3d2d` matches its remote. The wrapper started at `0db77227`, 30 commits ahead of its cached tracking ref. Its origin reported “Repository not found”. Neither is a hosted deployment source.
- PRD mapping covers TN-03, OP-01, OP-07, DL-09, PL-04, P2, P5 and P9. The dashboard stays read-only. It uses the existing React Query, tenant routes, Worker and D1 aggregation. No changes to commands, authentication, schema, bindings, package versions or deployment workflows.
- Changed under [the dashboard](../edgecms-saas/apps/admin/src/features/dashboard/) are the page, service matrix, tenant list, setup checklist and two component test files. [Accessibility coverage](../edgecms-saas/apps/admin/e2e/a11y-axe.spec.ts#L439) and [local persisted smoke](../edgecms-saas/apps/admin/e2e/live-persisted.spec.ts#L135) cover the real route.

## Release safeguards

- Treat a merge to hosted main as a production action. Preserve the previous good Worker ID and a fresh D1 bookmark before starting. Avoid overlapping main pushes. Follow both providers through terminal status, including any production hook. A failed job can already have uploaded a Worker.
- Check the actual serving revision, traffic split, route bindings and admin script after the final provider finishes. Verify the dedicated staging viewer, workspace identity and entry list. Recheck the dashboard with multiple workspaces and an anonymous public read. Use no production test writes.
- Read-only aggregate queries observed **zero pending production outbox rows** and **six pending staging rows**. The six had no matching enabled subscriptions or prior delivery records at inspection. No replay or deletion was requested. Recheck counts and active subscriptions before rollout, and monitor relay failures and KV persistence errors afterward.
- Recheck deployment system ownership before any release. While the shared trigger settings remain as requested, do not assume the two workflows are serialized. The recorded deployments overlapped.

## Pre-release baseline

| Environment | Active Worker at 100% | Previous version with the same Git tag |
| --- | --- | --- |
| Staging | `6d87d8bc-0765-4980-91f5-00f35cc478fd` | `979d2dcd-f021-4c4e-b31f-255e33a2a59e` |
| Production | `fd350814-ff39-4529-922f-17747733da39` | `b3bb0d71-4dea-43ac-97e5-de2ff418c6cc` |

Read-only `hosted-release-preflight.ts preflight` passed against the previous revision in both environments. Both reported 0.2.0, healthy deep checks, ready D1 and KV, no pending migrations, required secret names and valid recovery bookmarks. The sign-in shell and JavaScript each returned 200. These IDs precede the first candidate deployment.

For a subsequent rollout, capture new preflight receipts before any write. If that release regresses, restore the recorded prior known-good Worker ID, verify the Git revision and repeat smoke checks. With duplicate promotions, rolling back one version can leave the same revision live. Use the recorded known-good ID. The earlier production version `de445baa-014b-458f-b61a-ab306b7ab25b` has no revision tag and needs separate qualification. Worker rollback leaves D1 unchanged. No restore drill was performed.

## Local qualification

The two commits [3236948](https://github.com/skyvis-my/edgecms-saas/commit/323694835eb0b9d5605ab533c7ed5acc7b563f62) and [a91243a](https://github.com/skyvis-my/edgecms-saas/commit/a91243ae25dfc52c3cf3604b3bbf164836a5ea41) change 12 files. The binary diff against the hosted release base matches the admin and API changes in the shared checkout, with SHA-256 `9a19bb11b8f62911e448729cb88a624dc76a264c59dd9f495a6fb3d4eed27283`.

| Check | Result |
| --- | --- |
| Frozen install and `bun audit` | Bun 1.4.2, 788 packages checked, zero reported vulnerabilities |
| `bun run check:agent --scope release` | `check:all` and `check:release` passed. 5,031 passing tests, including 3,534 API and 983 admin. Clean receipt verified commit `a91243ae25dfc52c3cf3604b3bbf164836a5ea41`. Existing lint warnings remain. |
| `bun run check:coverage` | API 77.33% lines and 80.08% functions. Admin 66.61% lines and 58.60% functions. Both exceed 65% and 57% floors. No branch counters were available. |
| `bun run build` and `bun run check:bundle` | Admin initial JavaScript 257 KB gzipped against 290 KB. Raw Worker 4.44 MiB, above the 3 MiB warning but below the 5 MiB hard gate. |
| `bun run check:a11y`, `bun run test:prd-smoke`, `bun run test:bench` | 11 Chromium accessibility checks (one retry) plus visual-edit component checks and 9 mocked browser flows passed. 22 benchmarks passed before the UI-only permission follow-up. |
| Local persisted Playwright and manual screenshot inspection | Real local sign-in, create, publish, upload, workspace selection and anonymous verification passed. Checked fixture screenshots at 375, 1440 and 3440 pixels plus dark mode. Reran accessibility following an initial scan during the entry animation. Local runs skipped live CDN purge and real embeddings. |
| Focused regressions | 18 dashboard tests, 311 webhook tests and 14 rate-limit middleware tests passed. |

Reproduction uses the repository’s locked TypeScript in the temporary parent so external runtime and plugin consumers see the same compiler. From an isolated SaaS checkout containing the patch, with Bun 1.4.2 on PATH, the following commands are local only.

```sh
bun install --frozen-lockfile
export TMPDIR="$(mktemp -d)"
mkdir -p "$TMPDIR/node_modules/.bin"
ln -s "$PWD/apps/api/node_modules/typescript" "$TMPDIR/node_modules/typescript"
ln -s ../typescript/bin/tsc "$TMPDIR/node_modules/.bin/tsc"
bun run check:agent --scope release
bun run check:coverage
bun run build
bun run check:bundle
bun run check:a11y
bun run test:prd-smoke
bun run test:bench
SEED_ENV=local bun run smoke:e2e:local-live --live-persisted
```

The hosted [deployment runbook](../edgecms-saas/docs/deployment-runbook.md#cloudflare-workers-builds) describes the production preflight, staging account and recovery process.

## Hosted verification

- Initial staging Worker `a20a64f4-0d92-4d3d-b77e-2a4dc5b3731c` served `3236948`. The dedicated viewer signed in, read the fixture entries and signed out. The first browser run saw HTML at a JavaScript chunk URL and failed one collection test. That same URL then returned JavaScript and a full 10-test rerun passed. Check both asset content type and the shell revision during provider overlap.
- The initial viewer check led to the dashboard permission fix above. No production user sign-in or test content writes were performed.
- Final candidate staging Worker `4fb8c738-df5b-4e98-978d-edb1a9744ad7` served `a91243a`. Nine mocked flows, live API revision check and the signed-in staging smoke passed without retries. A separate real viewer session verified role, sole workspace, global and scoped restrictions, refresh, 375 px layout, collection navigation and session revocation. Multi-workspace and privileged setup were tested with local fixtures.
- Production preflight checked that exact candidate on staging, confirmed zero pending migrations and captured recovery information. Production had zero pending events. The six pending staging events still had no enabled destinations or previous deliveries.
- Accessibility timing remains a test issue. The normal axe gate passed with a publishing retry. Additional runs caught intermittent contrast warnings on the tenant list, publishing and settings during page entry. A diagnostic run waiting for network idle, fonts and finite animations passed all 11 without retries or exclusions. Stabilize scan timing in a separate test change.


## Main rollout and verification

[PR CI](https://github.com/skyvis-my/edgecms-saas/actions/runs/48949754097) passed on `a91243a` with no open review threads. Merge commit [fbdb5e4](https://github.com/skyvis-my/edgecms-saas/commit/fbdb5e496b2e525854385a6bb914c2a30dce32fb) has exactly the staged Git tree `c24c5660682063a7cdcad475b9d6c7c886dcbe24`. [Main CI](https://github.com/skyvis-my/edgecms-saas/actions/runs/48950446423), [SBOM and provenance](https://github.com/skyvis-my/edgecms-saas/actions/runs/48950446564) and the [GitHub release workflow](https://github.com/skyvis-my/edgecms-saas/actions/runs/48950446556) ran alongside Cloudflare Builds. The provider selector, triggers, route configuration and credentials were left unchanged.

- Cloudflare staging build `589bc0bc-5573-4efa-bba0-2dc444acf795` deployed Worker `64728879-403b-47b5-aec3-1db861e51d83`, passed the 10 browser checks and the dedicated viewer test, and requested production. GitHub subsequently deployed the same staging revision as `cc38fd05-1c15-4c2d-b131-47acbed584d0`.
- Cloudflare production build `1a5f70ad-2d67-438f-8236-fc8292a36393` failed at 08:14 UTC after production Worker `7befa6a4-6de8-453e-8b0c-d946cfb28827` had already taken 100% of traffic. The scheduler and queue steps succeeded. The routes API denied access to the build credential. Existing routes remained intact and the new release served healthy responses on both domains. Repeating this build would deploy the revision again without addressing the permission failure. It was left in its terminal failed state.
- GitHub CI, SBOM and provenance, and the release workflow all finished successfully. [GitHub production](https://github.com/skyvis-my/edgecms-saas/actions/runs/48950446556/job/150558392624) completed deployment and live revision verification. Cloudflare reported the following final assignments.

| Environment | Active Worker | Traffic | Revision | Pending migrations |
| --- | --- | --- | --- | --- |
| Staging | `cc38fd05-1c15-4c2d-b131-47acbed584d0` | 100% | `fbdb5e4` | 0 |
| Production | `51367b17-37e3-4857-9572-6e9312106dfd` | 100% | `fbdb5e4` | 0 |

Both Workers returned healthy version 0.2.0 and the full merge SHA. Health and readiness passed on both Worker origins and [the production domain](https://edgecms.skyvis.ai/api/health). The three routes `/cloud`, `/cloud/*` and `/api/*` all targeted the production Worker. The sign-in HTML referenced `index-CwnIFD7Y.js` and the two production origins served byte-identical JavaScript. A 375 px Chromium check rendered the email and password fields without a page error. The 32 redundant preload failures from the previous revision were unchanged, and all corresponding modules loaded under the correct mount.

The merged revision passed nine mocked browser workflows and one live API check in each environment. The ten production checks passed again after GitHub took over traffic. The signed-in staging viewer repeated the workspace, restricted summary, refresh, mobile layout, collection and sign-out checks. Read-only outbox counts were unchanged. Real outbound webhook receipt and signed-in production workflows were outside these tests.

**Rollback if required.** Use the pre-release production Worker `fd350814-ff39-4529-922f-17747733da39` for `c8e4a62`. The immediately preceding production Worker already contains `fbdb5e4`. Check active traffic, revision, sign-in and readiness after rollback. No D1 changes were needed. Keep the [GitHub preflight receipt](https://github.com/skyvis-my/edgecms-saas/actions/runs/48950446556) private.
