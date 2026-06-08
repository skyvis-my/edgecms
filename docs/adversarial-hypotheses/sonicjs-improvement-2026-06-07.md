# SonicJS Improvement Tranche Hypotheses

Date: 2026-06-07

## H1: Plugin SDK Docs Drift From Runtime Types

Risk: plugin authors follow `docs/public/plugin-sdk.md` or `@edgecms/plugin-sdk`, but runtime trusted catalog uses different field names, hook names, route constraints, or admin status shapes.

Test seam: compare SDK/docs names with `apps/api/src/plugins/*` and `apps/admin/src/features/plugins/api.ts`.

Status: tested for KV-backed enable state and route factory failure isolation. SDK remains workspace-local until packaging support exists.

## H2: New Workspace Package Breaks Root Scripts

Risk: adding `packages/plugin-sdk` changes `bun run --filter '*' build`, typecheck, lint, or workspace install behavior.

Test seam: package import check and root workspace checks.

Status: tested by direct Bun import and API typecheck. Full root checks deferred because repo has unrelated dirty app/API files.

## H3: Starter Template Implies A CLI That Does Not Exist

Risk: docs overpromise SonicJS-style create-app parity while only checklist scaffolding exists.

Test seam: README and quickstart wording must call it a checklist, not an installable CLI.

Status: tested by docs review; keep full CLI deferred until starter acceptance checks are reliable.

## H4: Example Plugin Specs Encourage Unsafe Public Routes

Risk: sample plugin docs push public plugin routes before tenant isolation, auth, and route-prefix safety are verified.

Test seam: sample plugin acceptance criteria require tenant isolation and safe route prefix tests.

Status: docs now mark public plugin routes as deferred until a safe namespace exists.
