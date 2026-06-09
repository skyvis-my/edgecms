# Agent Repo Map

Use this map when an agent needs to make a focused EdgeCMS change.

## Core Surfaces

- Admin app: `apps/admin/src/features`
- API worker: `apps/api/src`
- Shared schemas: `packages/schemas/src`
- Plugin SDK: `packages/plugin-sdk/src`
- Starter package: `packages/create-app`
- Public docs: `docs/public`
- GoalBuddy loop receipts: `docs/goals/sonicjs-differentiator-loop`
- Next-500 competitive loop: `docs/goals/sonicjs-strapi-next-500-loop`
- Release and utility scripts: `scripts`
- Smoke/starter seed proof: `scripts/seed-smoke-db.ts`, `scripts/seed-smoke-db.test.ts`, `templates/starter/scripts/seed.ts`
- Docs claim proof: `scripts/docs-claim-scan.ts`, `scripts/docs-quality.test.ts`
- Completion-gate proof: `scripts/goalbuddy-candidate-check.ts`, `scripts/goalbuddy-candidate-check.test.ts`

## Common Proof Commands

- Schemas: `bun test packages/schemas`
- API focused test: `bun test apps/api/src/tests/<surface>/<file>.test.ts`
- Admin focused test: `bun test apps/admin/src/features/<surface>/<file>.test.tsx`
- Scripts: `bun test scripts/*.test.ts`
- Docs claims/links: `bun run check:docs`
- Candidate ledger: `bun scripts/goalbuddy-candidate-check.ts`
- Candidate ledger with final-state gate: `bun scripts/goalbuddy-candidate-check.ts docs/goals/sonicjs-strapi-next-500-loop/significant-improvements.md docs/goals/sonicjs-strapi-next-500-loop/state.yaml`
- Next-500 ledger: `bun docs/goals/sonicjs-strapi-next-500-loop/check-significant-improvements.ts`

## Boundaries

- Public plugin routes stay blocked unless tenant, auth, and cache tests exist.
- NPM publish and deployed proof require operator approval/receipts.
- Docs can describe deferrals, but must not claim unavailable runtime behavior.
