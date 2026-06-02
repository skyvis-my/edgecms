# T009 RC Scope Partition Receipt

Date: 2026-06-01T14:19:27Z

Result: done

Decision: NO-GO to freeze the current full dirty tree as the EdgeCMS `0.1.0` release candidate.

Findings:
- Dirty tree mixes release gates, Cloudflare config, API/admin product hardening, generated/test changes, process docs, and GoalBuddy receipts.
- `bun run check:release` remains NO-GO on placeholder Cloudflare D1/KV IDs.
- Staging/production Workers, secrets, resources, rollback target, deploy ID, smoke, and watch evidence remain unproven.
- Prior T004/T005/T999 receipts already prove staging/production execution is NO-GO and full outcome is not complete.

Recommended partition:
- `release_readiness_first`: GO to isolate first, not enough to release.
  - `.github/workflows/deploy-production.yml`
  - `.github/workflows/deploy-staging.yml`
  - `apps/api/wrangler.toml`
  - `docs/deployment-runbook.md`
  - `docs/plans/2026-06-01-production-release-plan.md`
  - `scripts/check-release-readiness.sh`
  - `scripts/check-release-readiness.test.ts`
- `api_product_hardening`: owner decision required.
- `admin_product_hardening`: owner decision required.
- `ci_remote_smoke_process_docs`: owner decision required.
- `goalbuddy_board_receipts`: exclude from product RC by default; keep as process evidence or separate process commit.

Files needing owner decision:
- `.github/workflows/ci.yml`
- `package.json` remote smoke script hunks
- `docs/adversarial-hypotheses/.gitkeep`
- `apps/api/src/**` product hardening changes
- `apps/admin/src/**` product/admin changes
- `apps/admin/playwright.config.ts`
- `apps/admin/src/routeTree.gen.ts`
- `apps/api/src/tests/**`
- `apps/admin/src/**/*.test.ts`
- `AGENTS.md`
- `README.md`
- `docs/operations-guide.md`
- `.github/CODEOWNERS`
- `.github/pull_request_template.md`
- `docs/Agentic_Skepticism_Playbook.md`
- `docs/Cloudflare_Worker_Optimization_Playbook.md`
- `docs/Subagents_Self_Learning_Memory.md`

Stop conditions:
- Do not freeze all dirty entries as RC without owner approval.
- Do not stage product hardening files with release-readiness slice without review.
- Do not deploy, apply migrations, roll back, read secret values, or tag RC while `check:release` is red.
