# T006 Migration Path Readiness Receipt

Date: 2026-06-01T14:05:12Z

Result: done

Changes:
- Added `migrations_dir = "drizzle/migrations"` to staging and production D1 bindings in `apps/api/wrangler.toml`.
- Added `check:release` coverage for env-specific D1 `migrations_dir`.
- Added regression coverage for missing env `migrations_dir`.
- Updated release plan and deployment runbook to document the env D1 migration path requirement.

Verification:
- `bun test scripts/check-release-readiness.test.ts` -> PASS, 4 tests.
- `cd apps/api && bunx wrangler d1 migrations list DB --env staging --local` -> PASS, Wrangler finds migrations and prints "Migrations to be applied".
- `cd apps/api && bunx wrangler d1 migrations list DB --env production --local` -> PASS, Wrangler finds migrations and prints "Migrations to be applied".
- `bun run check:release` -> expected NO-GO only because `apps/api/wrangler.toml` still contains placeholder D1/KV IDs.
- `bun run check:merge-markers` -> PASS.

Release status:
- Still NO-GO. Local migration-path blocker is fixed, but Cloudflare placeholder IDs and external resource/secret/deploy blockers remain.
