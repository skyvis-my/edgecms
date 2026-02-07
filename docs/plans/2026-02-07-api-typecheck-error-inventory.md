# API Typecheck Error Inventory (Baseline)

Date: 2026-02-07
Source: `/tmp/edgecms-typecheck-before.out`
Command: `bun run typecheck`

## Summary
- Total `edgecms-api` type errors: **163**
- Distinct files: **13**

## Errors by file

| Count | File |
|---:|---|
| 50 | `src/tenants/tenants.service.test.ts` |
| 39 | `src/versioning/versioning.service.test.ts` |
| 21 | `src/versioning/retention.service.test.ts` |
| 9 | `src/tenants/tenants.controller.ts` |
| 9 | `src/tenants/tenant-integration.test.ts` |
| 9 | `src/sync/sync.controller.test.ts` |
| 7 | `src/scheduling/publish-scheduler.test.ts` |
| 6 | `src/tenants/provisioning.service.test.ts` |
| 5 | `src/tenants/tenants.controller.test.ts` |
| 5 | `src/main.test.ts` |
| 1 | `src/sync/sync.service.test.ts` |
| 1 | `src/public/public.controller.ts` |
| 1 | `src/public/public.controller.test.ts` |

## Notes
- The plan’s grep pattern (`"edgecms-api typecheck:"`) did not produce a subset file from the raw output directly, so grouping was derived from the captured log via file extraction.
- Inventory is baseline-only and intentionally does not include remediation changes.
