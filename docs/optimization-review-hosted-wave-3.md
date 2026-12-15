# Hosted admin and API optimization review, wave 3

18 Muse Ember assignments ran across Muse, Cursor and OpenCode. Integration covered two additional approval read paths and cross-module checks. The ranking weighs correctness, frequency, scaling and strength of evidence. P0 requires a demonstrated critical incident. None surfaced. P1 covers a release decision that could fail open on inconsistent data and a reproducible database limit violation. P2 covers repeated or scaling work. P3 covers smaller local improvements.

## Ranked changes

Paths refer to the hosted repository under apps/api/src or apps/admin/src. Counts come from local tests, synthetic examples and query inspection. A request, a SQL statement and a billed row are distinct units.

| Rank | Priority | Change | Evidence and limits |
| --- | --- | --- | --- |
| 1 | P1 | Batch approval stage definitions and require a complete set in approvals/approvals.service.ts | Three stage reads become one. A missing tenant-local definition now blocks promotion even if every record says approved. Incomplete boards return an error and stay out of both summary lists. |
| 2 | P1 | Bound component reads and resolve ID or slug in content-components/content-components.repository.ts | A 100-ID query produced 102 parameters. It now splits at 99 IDs plus one tenant binding. Slug hits and misses take one statement instead of two. SQLite used both indexes and sorted the matches for ID priority. |
| 3 | P2 | Batch the release dashboard in approvals/approvals.repository.ts | Two releases with two stages each took 15 ordinary selects before batching and five after, plus the unchanged distinct-ID query. The dashboard still caps at 80 releases. |
| 4 | P2 | Batch the reviewer inbox in approvals/approvals.service.ts | Four pending items required at most four selects. A 100-release inbox may need a second summary chunk. Approver selection uses tenant, role and user. Earlier required stages still block later ones. |
| 5 | P2 | Replace two warm snapshot checks with one in sync/sync.repository.ts | A warm pull no longer reads the schema payload. Tests include a logged latest snapshot with an older unlogged snapshot, tenant and global scope. Cold pulls still load the payload. |
| 6 | P2 | Aggregate usage at the database in usage/usage.repository.ts | Four daily rows yield two metric/detail totals and preserve a source count of four. This bounds Worker transfer by the number of groups. Billing and quotas are unchanged. |
| 7 | P2 | Use one schedule upsert in scheduling/schedule-intents.repository.ts | First arm uses one conflict-aware insert instead of a missed update plus insert. Re-arming resets retries and preserves creation metadata. Older adapters retain the fallback. |
| 8 | P2 | Scope offline drains by tenant in features/sync/sync-engine.ts | The existing tenant/status index excludes other tenants' pending commands before materialization. The queue still sorts and checks scope. |
| 9 | P2 | Tighten cache sweep candidates in cache/snapshot.service.ts | A synthetic 59,400-row scan returned 4,400 candidates instead of 19,400 with the same 400 matches. The final regex controls removal. PostgreSQL translates the two literal patterns in hosting/bindings/postgres-d1.ts. |
| 10 | P2 | Disable irrelevant entry queries in features/scheduling/pages/overview.tsx | Single-action filters enable one status instead of two. Hidden errors and retries are excluded. Initial All still enables both requests. |
| 11 | P2 | Keep column definitions stable in features/entries/components/entries-table.tsx | Rerenders reuse columns while collection and tenant are unchanged. Edit links use the route tenant directly, eliminating per-row storage reads. |
| 12 | P2 | Reuse immutable history previews in features/versioning/components/rollback-dialog.tsx | Opening from history skips one detail request. A caller without a preview still fetches it. Rollback remains a separate mutation. |
| 13 | P2 | Share the entry lookup in versioning/versioning.service.ts | A two-version diff uses three reads instead of four. Version lookups run together after the scoped entry check. |
| 14 | P2 | Share channel release reads in releases/releases.service.ts | Three pointers to two releases trigger two concurrent lookups. Pointer order and missing labels are preserved. |
| 15 | P2 | Reuse collection state in collections/collections.service.ts | Update and schema preview reuse one fetched collection. Standalone preview retains its lookup and missing-row handling. |
| 16 | P2 | Hash repeated subjects once per scan in audit/audit-chain.ts | A 20-event fixture required 21 subject digests instead of 40. The verifier caches up to 4,096 distinct subjects per scan. Audit writes are unchanged. |
| 17 | P2 | Join extracted text once in ai/rag.service.ts | The delegated differential run reported zero differences in 160,016 cases. Leaf order, traversal caps and character limits remain in effect. No inference was run. |
| 18 | P3 | Bound initial locale preview rows in features/releases/components/locale-preview-dialog.tsx | A 120-cell fixture renders 50 rows initially. Each list has its own expansion control. Network payload is unchanged. |
| 19 | P3 | Reuse serialized field attributes in features/collections/components/schema-evolution-preview.ts | A one-field diff went from 14 serializations to at most two. Structurally equal options still produce no diff. |
| 20 | P3 | Align dashboard publication counts in features/dashboard/dashboard-page.tsx | A synthetic 20 published out of 10 total displays 10 and 100% consistently with Insights. This display guard leaves the source counters unchanged. |

## Interpretation and verification

The [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) specify 100 bound parameters per query. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) depends on rows read and written. Fewer requests, transferred values or JavaScript operations alone cannot establish bill savings. Measure production rows read, latency and traffic mix before estimating spend. The [SQLite query plan guide](https://sqlite.org/eqp.html) explains the index checks. Column memoization follows [React's dependency guidance](https://react.dev/reference/react/useMemo) and correctness stays independent of cache retention.

Local verification used the migrated SQLite schema, including a schedule re-arm that retained its ID and creation time, updated the date and reset retries. An isolated PostgreSQL instance selected the two expected versioned keys and excluded both near misses. The admin production build passed its initial JavaScript budget at 147 KB compressed against 190 KB. The Worker built at 2.55 MiB. A local Miniflare run checked liveness, page totals, anonymous access, read-only admin credentials, scoped content keys and cache headers. The checks used synthetic accounts and data. No hosted rollout or migration was performed.

The final `bun run check:all` completed successfully with 5,477 passing tests across the workspace, including 3,677 API and 1,254 admin tests. Lint emitted non-blocking warnings. The separate `bun run build:admin`, `bun run check:bundle`, API `bun run build:worker` and `git diff --check` passed. All 59 pre-existing modified or untracked files matched the saved baseline byte for byte.
