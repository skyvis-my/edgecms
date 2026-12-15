# Hosted optimization review, wave 5

Nine Muse Ember assignments ran across Muse, Cursor and OpenCode. This review covers changes since the start of this pass in edgecms-saas. Prior passes are excluded. Priorities reflect impact and frequency. No P0 incident was demonstrated. P1 covers correctness and operational limits, P2 repeated work, and P3 local simplification.

## Ranked changes

| Rank | Priority | Change | Evidence from local tests and review |
| --- | --- | --- | --- |
| 1 | P1 | Preserve resolved IDs in tenants-usage.service.ts | A second tenant with a slug equal to the first tenant's ID previously displaced its usage. Internal calls preserve IDs. Explicit slug exports still select by slug. |
| 2 | P1 | Bound retention delete parameters in versioning.repository.ts | A 250-ID delete now binds one JSON value. Other entries and the current version survive. |
| 3 | P1 | Propagate failed usage reads in tenants-usage.repository.ts | An injected database failure now stops an export instead of reporting zero usage across the fleet. Missing legacy tables or columns retain the compatibility fallback. |
| 4 | P1 | Share subscription selection in preferred-subscription.ts | Overlapping provider and internal plans now follow billing's provider-first, newest-first ordering in one pass. No subscription writes changed. |
| 5 | P1 | Bound webhook list and history reads in webhooks.repository.ts | Nonfinite limits previously returned all 120 webhooks or 60 history rows. Defaults return 100 or 50. Fractions are floored. |
| 6 | P2 | Group operator summary reads by tenant | 100 workspaces took 803 SQL statements before and six after. Member counts already in the directory response are reused. |
| 7 | P2 | Aggregate usage exports by source | 100 workspaces took 703 statements before and seven after. One join counts entries across over 100 collections without enumerating their IDs. |
| 8 | P2 | Batch active workspace usage in quota-alerts.service.ts | A quiet 40-workspace fixture including one suspended workspace fell from 274 statements to seven. Alert delivery still has separate costs. |
| 9 | P2 | Batch command previews in diff.service.ts | Bulk updates read up to 100 unique IDs per call. A duplicate across the batch boundary no longer causes a second query. Mapping back to the input preserves duplicates and skips missing entries. Singleton previews reuse the loaded row. |
| 10 | P2 | Read latest delivery status once per webhook | The SQLite plan went from three correlated status lookups to one. Tests check empty and tenant-filtered summaries. |
| 11 | P2 | Batch suggestion count and page in imports.repository.ts | Two SQL statements share one D1 batch. Drivers without batch support run both reads concurrently. |
| 12 | P2 | Run independent import context reads concurrently | Deferred tests show all three tools start before any resolves, with citations in request order. Siblings may finish even if one fails. |
| 13 | P2 | Defer closed relation pickers | A closed picker skips the 100-entry candidate request unless it needs a selected one-to-one label. |
| 14 | P2 | Reuse relation chip work | Stable handlers and memoized sorting avoid a second entry data scan on an unchanged render. |
| 15 | P2 | Scope approval refreshes | Stage decisions refresh dashboard, pending work, affected board and releases once through invalidation. Workflow changes refresh all dependent approvals. |
| 16 | P2 | Reuse locale review inputs | Source comparisons run once per field. Opening the schedule panel reuses the selected snapshot, reducing two editor reads to one in the fixture. |
| 17 | P2 | Narrow retention reads and share the deletion policy | Only the entry version is fetched. Preview and enforcement share the age and count rules. A 600-version fixture kept exactly versions 550 through 600. |
| 18 | P3 | Isolate workflow editor state | Editing the name no longer rerenders pending, dashboard or board badges. |
| 19 | P3 | Extract permission-grid-model.ts | Pure tests cover wildcard expansion, condition preservation and serialization. Stable empty cells and memoized fingerprints reduce render work. |
| 20 | P3 | Track the highlighted visual-edit element | The DOM fixture counted five whole-document hover-class searches before the change and zero after. Stopping the editor also clears the tracked outline. |

## Audit decisions

The retention SQL age prefilter was dropped. It depended on timestamp formatting, duplicated the policy and required an extra query on short histories. The bounded, paged metadata scan remains. The workflow-only invalidation proposal failed a cache test because the dashboard embeds the workflow and existing boards resolve stage definitions. Broad invalidation remains for workflow edits.

Cloudflare documents a [100-parameter limit per D1 statement](https://developers.cloudflare.com/d1/platform/limits/). The grouped 100-workspace summary and export were exercised on local Miniflare D1 as well as SQLite. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) depends on rows read and written. Statement counts describe database calls and do not establish production savings.

## Integration evidence

The client review also consolidated URL construction, header handling and response parsing across six collection methods. The minified client entry fell from 32,545 to 31,093 bytes. Tests cover 304 responses, metadata, error messages, cancellation and key forwarding. Visual editing now tracks only highlights set by the runtime. It leaves externally applied hover classes alone.

- The final `bun run check:all` passed with 5,568 tests and zero failures. It rebuilt the client before testing consumers. Existing lint warnings remain outside the 43 files changed in this pass. Scoped oxlint and `git diff --check` were clean.
- `bun test --isolate --preload ./apps/admin/test-utils/setup.ts ./packages/client/src/__tests__/visual-edit.test.ts` exercised all 15 client visual-edit tests with a DOM, including teardown.
- `bun run build:admin` and `bun run check:bundle` passed at 147 KB gzipped initial JavaScript against a 190 KB budget. The API Worker build passed. Miniflare smoke checks covered liveness, pagination, rejected credentials, scoped admin and content keys, and public versus private cache headers using local fixtures.
- All 152 previously modified or untracked SaaS files matched their initial bytes. No production data, deployment or live billing was involved.
