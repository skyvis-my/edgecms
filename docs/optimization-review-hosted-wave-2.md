# EdgeCMS hosted optimization review, wave 2

The baseline is SaaS commit `55f072b`. Eight Muse Ember 1.1 agents worked through Muse, Cursor and OpenCode. This review ranks ten local changes by frequency, avoided work and confidence in the evidence. The ranking is an engineering judgment. It uses synthetic data, without production traffic weights or a billing forecast.

Paths below are relative to the SaaS repository. API paths start in `apps/api/src` and admin paths start in `apps/admin/src`.

| Rank | Change and owner | Observed result | Constraint |
| --- | --- | --- | --- |
| 1 | Batch pagination in `entries/entries.repository.ts` | Both list methods send count and page in one D1 batch. Opt-out sends one page statement. | Two SQL statements remain. Tenant, visibility and beyond-end totals are tested. |
| 2 | Reuse asset rows in `media/media.service.ts` | Exact variant lookup needs two database calls instead of three. Original-only fallback uses one instead of two. | Applies on metadata misses. Private and deleted assets remain excluded. |
| 3 | Return key metadata directly in the admin and content token repositories | Mint uses one token statement instead of two. First revoke uses one instead of three. List and mutation results omit hashes. | A repeat revoke reads the original timestamp. The first successful update alone emits the admin revoke audit. Audit statements are excluded from counts. |
| 4 | Measure GraphQL depth and complexity together in `graphql/d1-guard.ts` | Two traversals become one. An agent's local 3,000-iteration fixture with 20 aliases and a 42-field fragment took 20–22 ms versus 40.5 ms. | Measures guard work only. Tests cover cycles, reused fragments, page multipliers and multiple operations. |
| 5 | Skip editor echoes in `features/entries/components/field-renderers/rich-text-editor.tsx` | Matching controlled values skip the extra editor serialization. | The marker is consumed on sync. A regression test changes the value externally, then reapplies the prior edit. Cloned documents still need comparison. |
| 6 | Remove the unused webhook subscription path in `webhooks/queue-producer.ts` | One database-backed subscription filter now serves the command engine and scheduler. Removed the alternate index, cached argument and no-op invalidations. | This simplifies maintenance. Production already used the scoped query, so no live query saving is claimed. |
| 7 | Prepare visitor reports in `analytics/visitor.service.ts` | Three calls build one query per database client. Tenant and date range bind separately. | Agent timing for a small SQLite fixture dropped from 0.069 to 0.040 ms. A 122,880-row fixture was effectively unchanged. No results are cached. |
| 8 | Share bearer parsing in `shared/utils/bearer-token.ts` | The guard, MCP and key readers can reuse one strict parse of an unchanged header on one request. | Header changes force parsing again. Session and JWT verification stay separate. |
| 9 | Reuse serialized JSON in `public/etag.ts` and `public/public.service.ts` | A fallback snapshot now serializes once on both cache hit and miss. | Ordinary snapshots with a timestamp or embedded tag already avoid this work. The tag generator owns all marker rules. |
| 10 | Bound eager thumbnail loading in `features/assets/media-grid-view.tsx` | At most one initial row of one to four images is prioritized. Remaining images keep lazy loading, including virtual overscan after scrolling. | Tests verify scheduling attributes and URLs. Browser load time and bandwidth impact remain unmeasured. |

## Why the single-query pagination experiment was rejected

An in-memory SQLite fixture held 10,000 rows with 2 KiB bodies, an index on collection and creation time, and a 20-row first page ordered newest first. The median of 11 local executions was 0.277 ms for separate count and page statements and 81.227 ms for a page with `count(*) over ()`. The latter plan added a temporary B-tree for sorting and scanned a subquery. The final implementation preserves both indexed statements and reduces calls across the Worker boundary. These timings compare SQL designs only.

## Evidence and rollout

- [D1 batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/) describe one call with ordered statements in one transaction. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) distinguishes rows read and written. A smaller response or fewer network calls alone cannot establish a bill reduction.
- [SQLite RETURNING](https://www.sqlite.org/lang_returning.html) allows the token repositories to return metadata from the mutation. The migrated SQLite fixture records SQL for both token families.
- [Image fetch priority](https://developer.mozilla.org/en-US/docs/Web/API/HTMLImageElement/fetchPriority) is a browser hint. Check the media grid on constrained networks before attributing any user-facing improvement.
- For a later release, compare D1 rows read, requests per list and media fallback, Worker CPU by route, and first-row image timing. Keep token and webhook behavior tests in the release gate. No schema migration is required.

## Local verification

The full SaaS `bun run check:all` passed with existing lint warnings. The API suite passed 3,653 tests and the admin suite passed 1,240. The admin build and bundle gate passed with 147 KB gzipped initial JavaScript against a 190 KB budget. The Worker build was 2.55 MiB.

A local Miniflare run with two synthetic entries returned the newest entry on page one and an empty page three, both with total two. It returned 401 for missing admin credentials, 403 for a read-only delete, 403 for an out-of-scope content read and 200 for an allowed read with private, no-store caching. The anonymous published read retained public caching. No hosted deployment or live customer test was performed.
