# T008 Release Candidate Scope Receipt

Date: 2026-06-01T14:19:27Z

Result: done

Decision: release candidate scope is classified but not frozen.

Current dirty scope observed:
- Total dirty entries: 58.
- Release-readiness changes: 7 entries.
  - `.github/workflows/deploy-production.yml`
  - `.github/workflows/deploy-staging.yml`
  - `apps/api/wrangler.toml`
  - `docs/deployment-runbook.md`
  - `docs/plans/2026-06-01-production-release-plan.md`
  - `scripts/check-release-readiness.sh`
  - `scripts/check-release-readiness.test.ts`
- Goal receipts/board: 1 untracked goal directory.
- API hardening/product code: 9 entries.
- Admin product code: 7 entries.
- Test/generated files: 22 entries.
- Process/docs/repo metadata: 10 entries.
- Needs owner decision: `.github/workflows/ci.yml` and `docs/adversarial-hypotheses/`.

Release-candidate blocker:
- Scope is not frozen because the dirty tree includes product code, tests, generated files, process docs, repo metadata, and release-readiness work together.
- No staging or production deployment should proceed until the release owner either stages an intentional release candidate containing the broader hardening/product changes or isolates release-readiness changes from unrelated work.

Recommended next safe action:
- Owner/Judge should decide whether the broader API/admin hardening changes are part of EdgeCMS `0.1.0` RC.
- If yes, run full review against those product changes before tagging/deploy.
- If no, isolate only the release-readiness files in a scoped branch/commit and leave unrelated dirty work unstaged.
