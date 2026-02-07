---
agent: Backend_Scheduling
task_id: "2.3"
status: Success
failure_point: null
delegation: false
important_findings: false
compatibility_issues: false
---

## Summary
Implemented dynamic cache TTL computation based on upcoming transitions. Integrated into public API cache headers and KV snapshot TTLs. 11 tests pass.

## Details
- TTL service: queries nearest future publish_at/unpublish_at, computes min(defaultTTL, seconds_until_transition)
- TTL bounds: 60s minimum, 3600s maximum
- Multi-tier caching: browser (60s max), CDN (300s max), KV (3600s max)
- Integrated into all 3 public API endpoints (list, entry, singleton)
- KV service updated to enforce TTL bounds

## Output
- `apps/api/src/scheduling/ttl.service.ts`
- `apps/api/src/scheduling/ttl.service.test.ts` (11 tests)
- `apps/api/src/cache/kv.service.ts` (modified)
- `apps/api/src/cache/kv.service.test.ts` (modified)
- `apps/api/src/public/public.controller.ts` (modified)

## Validation
11 TTL tests + updated KV tests all pass. Covers imminent, distant, multiple transitions, TTL clamping.

## Issues
None

## Next Steps
None — this task has no downstream dependencies within the scheduling stage.
