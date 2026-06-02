# T007 Deploy Workflow Gate Receipt

Date: 2026-06-01T14:19:27Z

Result: done

Decision: GO for local CI gate patch; NO-GO for staging or production deploy.

Changes:
- Added `bun run check:release` before `bun run deploy:staging` in `.github/workflows/deploy-staging.yml`.
- Added `bun run check:release` before `bun run deploy:production` in `.github/workflows/deploy-production.yml`.
- Added `check:release` workflow gate checks for staging and production deploy workflows in `scripts/check-release-readiness.sh`.
- Added regression coverage that fails when a deploy workflow skips `check:release`.

Verification:
- `bun test scripts/check-release-readiness.test.ts` -> PASS, 5 tests.
- `bun run check:release` -> expected NO-GO only because `apps/api/wrangler.toml` still contains placeholder D1/KV IDs. New workflow gate checks pass.
- `bun run check:merge-markers` -> PASS.
- `bunx actionlint .github/workflows/deploy-staging.yml .github/workflows/deploy-production.yml` -> PASS, no output.
- Workflow order check -> staging `check:release` line 40 before deploy line 43; production `check:release` line 35 before deploy line 38.

Release status:
- Still NO-GO. This prevents automation from deploying while release readiness is red, but does not resolve Cloudflare IDs/resources/secrets, dirty release scope, rollback proof, or deploy approval.
