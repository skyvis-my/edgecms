# Hosted admin and API review, wave 4

Twelve Muse Ember assignments ran across Muse, Cursor and OpenCode. Eleven completed independently. I took over the directory query after reproducing a pagination error and rejecting a proposed grouping query that could select an arbitrary membership. The ranking combines user impact, frequency, scope and the strength of local evidence. P1 means an important correctness risk, P2 means repeated or scaling work, and P3 means a localized simplification. No P0 incident was demonstrated.

The review compared the hosted tree against a snapshot of 107 existing modified or untracked files. The work builds on the existing edits in the entry repository and the PostgreSQL translator and its test. All other pre-existing file contents were checked against the snapshot. Paths below start at apps/api/src or apps/admin/src inside edgecms-saas.

## Ranked fixes

| Rank | Priority | Method and location | Evidence and decision |
| --- | --- | --- | --- |
| 1 | P1 | Keep relation reads in scope in relations/relations.resolver.ts | Population now forwards the tenant to the relationship query as well as the target query. A foreign-tenant fixture returns no edges. No confirmed production disclosure. |
| 2 | P1 | Bound text lists in database/text-list.ts | A 100-ID media read used 101 parameters. Full scoped entry and collection queries could use 102, and a relation query with 100 IDs and 100 fields could use 202. Large lists use a single JSON binding. The existing caps remain. |
| 3 | P1 | Return actual mutation IDs in media/media.repository.ts | Soft delete, repeat and hard delete went from five statements to three. Each write is atomic and still tenant-scoped. Only affected IDs contribute to storage cleanup and accounting. Returned IDs are a set with no ordering guarantee. |
| 4 | P1 | Share webhook reads within one tenant in features/webhooks/api.ts | A fresh matching list skips one detail request. Stale, invalidated, failed and foreign lists cannot seed the editor. Tests cover identical IDs and late responses. Webhooks, collections and the picker share hooks/use-tenant-scope.ts. |
| 5 | P2 | Page users before duplicate memberships can fill a page in users/users.repository.ts | A two-row page formerly returned the first user twice. It now contains two users, ordered by ID. The global directory uses the lowest tenant ID as a deterministic representative membership. Scoped listings retain that tenant's role. This is display data only. |
| 6 | P2 | Honor GraphQL batch limits in graphql/dataloader.ts | Five keys at batch size two dispatch as 2, 2, 1. A failing chunk rejects only its own items. Sizes below one fall back to the default, avoiding a zero stride. |
| 7 | P2 | Bound independent relation reads in relations/relations.repository.ts | A 250-source fixture issues two reads, then one. Out-of-order completion preserves chunk order. Each chunk may materialize 10,000 rows, so concurrency is capped at two. |
| 8 | P2 | Narrow webhook prefetch in webhooks/queue-consumer.ts | A 101-ID fixture uses batches of 100 and one. The query selects eight delivery fields and skips events, backoff and timestamps. Failed prefetch still permits individual reads. |
| 9 | P2 | Write webhook payloads once in webhooks/queue-consumer.ts | The claim stores the payload. Subsequent retry and terminal updates omit it. This assumes the existing event and webhook pair identifies the original payload. Status and attempt checks stay in place. |
| 10 | P2 | Count memberships for the displayed tenants in tenants/tenants.repository.ts | One SQL statement uses per-tenant counts against the membership key, replacing a full grouped subquery. SQLite tests include a tenant with zero memberships. Actual cost depends on distribution. |
| 11 | P2 | Centralize variant hydration in media/media.repository.ts | Search, listing and both ID lookups share one attachment function. Batch reads preserve requested order and distinguish live assets from deleted ones. |
| 12 | P2 | Reuse picker metadata in features/assets/asset-picker.tsx | The 60-asset fixture went from 416 filename accesses to 60. Selection uses an ID map. Filtering shares the manager's match rules. |
| 13 | P2 | Memoize media list rows in features/assets/media-list-view.tsx | Twenty stable assets had zero extra filename reads during a rename draft edit. Preview and formatting remain render inputs so a changed tenant updates image URLs. |
| 14 | P2 | Share field metadata in features/collections/components/field-editor.tsx | The editor builds the peer field list once. Editing a migration name no longer renders inputs on the other two fixture rows. |
| 15 | P2 | Reuse collection table state and dialog actions in features/collections/components | An unchanged parent render no longer rebuilds the table or notifies context consumers. The shared dialog hook uses a stable functional update and preserves toggle behavior. |
| 16 | P2 | Memoize AI review results in features/ai | The command diff and import dry run each serialized once instead of three times across two unrelated updates. The tests used synthetic data without inference calls. |
| 17 | P2 | Defer invitation setup in features/users/components/users-dialogs.tsx | The invite form and its roles subscription first mount on opening. Initial opening may show the existing roles loading state. The form stays mounted for closing and resetting. |
| 18 | P3 | Reuse tenant summaries in features/tenants/pages/tenant-list.tsx | An unrelated dialog keystroke previously repeated three list passes. Stable list and filters now skip those passes. |
| 19 | P3 | Traverse locale fallbacks once in locale/locale.ts | Marking locales at enqueue time removes duplicate visits. A head cursor avoids shifting the array. Tests cover diamonds, cycles and ordering. Typical locale graphs are small. |
| 20 | P3 | Share localized value resolution in locale/locale.ts | Ordinary and provenance-aware flattening use one loop with one lookup per candidate. Tests cover exact locales, empty strings, false, zero and scalar passthrough. Timing differences were within noise. |

## Audit record

- **Database loop.** Migrated SQLite fixtures reproduced oversized statements. Local Miniflare D1 ran the actual media repository against 100 IDs and preserved the foreign tenant's asset through both deletion paths. A disposable PostgreSQL instance verified the translated list predicate with a scoped delete. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) specify 100 parameters per statement. [SQLite RETURNING](https://www.sqlite.org/lang_returning.html) leaves the output order unspecified.
- **Admin loop.** Regression tests caught stale webhook seeds and previews that did not change with their tenant. Matching list data retains its original timestamp, following [TanStack Query's initial-data guidance](https://tanstack.com/query/latest/docs/framework/react/guides/initial-query-data). Targeted tests were rerun with isolation after the corrections.
- **Integration loop.** The review caught a fractional batch stride, unbounded relation concurrency, test doubles with incorrect TypeScript types and duplicate test module imports. The directory check used two tenants and two users, including one user without membership.
- **Cost interpretation.** These are local statement, rendering and serialization measurements. [Cloudflare D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) depends on rows read and written. Reduced payloads or round trips alone do not establish lower bills.

## Final verification

The hosted workspace passed `bun run check:all` with 5,515 tests and zero failures, including 3,694 API and 1,275 admin tests. Lint reported non-blocking warnings. The admin build loaded 147 KB compressed initially against a 190 KB budget. The Worker built at 2.55 MiB. Local Worker checks covered liveness, read-only admin access, denied writes, scoped content keys, invalid credentials, anonymous reads, cache headers and pagination. The local D1 media checks passed again. `git diff --check` passed. No hosted environment, production data or live billing was changed.
