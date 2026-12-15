# Hosted optimization review, wave 6

Nine concurrent Muse Ember assignments across Muse, Cursor and OpenCode covered the hosted API and admin. The integration pass covered plan checks, daily metering and shared queries. Rankings reflect the risk to users first, then repeated work in normal use. No P0 incident was demonstrated. Measurements below use local fixtures.

## Ranked changes

| Rank | Priority | Area | Evidence and outcome |
| --- | --- | --- | --- |
| 1 | P1 | Billing plan limits | A workspace slug matching another tenant ID could displace the tenant's usage. Plan checks now use the resolved ID and read only the requested metric plus subscription. Seats take three statements and the other metered dimensions take two. Tests cover the collision, 110 extra collections, expired invites, deleted media and prior-month tokens. |
| 2 | P1 | Snapshot integrity | Failed source reads previously became zeros. Reads now finish before writes begin. A failure test confirms the existing snapshot survives. |
| 3 | P2 | Metering query ownership | Daily and monthly reports, plan checks and operator totals share metric queries. A join replaces the list of collection IDs. The 100-tenant fixture went from 804 SELECTs to 11 with 112 collections in one tenant. |
| 4 | P2 | Daily writes | Groups of up to 16 rows reduce 700 statements to 44 in one D1 batch. Repeated keys start a new group. Snapshot gauges replace values and event counters add deltas. |
| 5 | P2 | AI context deadline | A hung search exceeded the former 1.5-second test bound. With a 20 ms deadline it now returns no citations and records a timeout. A late search resolution starts no further reads. Already submitted work and audit writes can still take time. |
| 6 | P2 | Search hydration | Collection filtering reduces four candidate IDs to two in the fixture. Hydrated entries still undergo the collection check. |
| 7 | P2 | Privacy exports | The audit query selects the nine fields used by the export out of 16 available fields. |
| 8 | P2 | Change log pagination | Fetching one extra row removes the phantom next cursor on an exactly full final page. This avoids an empty request and its audit write. Tests check gap-free paging. |
| 9 | P2 | Promotion cache warming | Duplicate paths consume one target slot. Deduplication precedes the cap and preserves first-seen order, locale and singleton routes. |
| 10 | P2 | Virtual tables | Three movements inside a window produced 39 extra cell renders before and zero after. Functional state updates also handle a jump and return in the same batch. |
| 11 | P2 | Table filters | Three closed renders now perform zero facet calculations. Opening still shows available counts. |
| 12 | P2 | Release review | Typing no longer renders the history table twice in the fixture. Closed review dialogs disable three reads. The normal deferred panel already mounts open. |
| 13 | P2 | Section editor | Reusing parsed blocks keeps inputs mounted for unchanged legacy blocks without IDs. The test checks DOM identity. |
| 14 | P2 | Array editor | Invalid dates display an empty input without throwing. An unchanged JSON field serializes once across two renders. |
| 15 | P3 | Sync header | Selectors ignore unrelated store counts. Profiler tests verify displayed status still updates. |
| 16 | P3 | Conflict dialog | Subscribing only to the refresh action avoids background status renders. Derived field comparisons follow the conflict object. |
| 17 | P3 | Plugin dispatch | Each dispatch creates one shallow frozen context shared by its handlers. A later change to the caller's top-level fields no longer reaches the next handler. |
| 18 | P3 | Plugin metrics | A dedicated timeout error distinguishes timer expiry from a handler reporting an upstream timeout. |
| 19 | P3 | Image headers | Signature dispatch and direct reads avoid temporary views. The implementation matched the prior parser on 30,000 generated offset views, including truncated inputs. |
| 20 | P3 | Variant planning | Constructing metadata directly preserves absent dimension keys. The local microbenchmark measured 373 to 202 ns per call. End-to-end upload latency was not measured. |

## Audit and constraints

The first loop used focused Bun suites with explicit isolation. The integration loop caught two additional failures in new tests, covering delayed search completion and batched scroll events. Both pass after correction. A proposed 150-collection warming cap was dropped because the caller already retrieves at most 100 collections.

The [D1 parameter limit](https://developers.cloudflare.com/d1/platform/limits/) is 100 per statement. Six parameters per gauge allow 16 rows with four slots left. [PostgreSQL conflict handling](https://www.postgresql.org/docs/current/sql-insert.html) requires distinct target keys within a statement. The duplicate-key test runs on SQLite. PostgreSQL was not exercised live.

Local Miniflare D1 replayed 100 tenants with one shared owner and 112 collections in one tenant. Two runs each performed 11 reads and 44 writes in a [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/). Exactly 700 gauge rows remained. These counts measure SQL statements. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) depends on rows scanned and written, so the statement reductions do not establish a billing reduction.

The daily directory continues to return up to 100 tenants per invocation. Owner workspace counts now use a database count without the directory limit. For multiple owners the smallest user ID determines the reported account instead of an unordered first row. Operator reports retain their missing-schema compatibility fallback. No changes to the public fork, database schema or deployment configuration were required.

## Final verification

- `bun run check:all` passed with 5,608 passing tests across the workspace, including 3,745 API and 1,315 admin tests. Lint reported nonblocking warnings.
- `bun run build:admin`, `bun run check:bundle` and `bun run build:worker` passed.
- Local Worker requests exercised liveness, admin pagination, anonymous access, scoped admin reads, denied deletes, content-key restrictions and cache headers. No live tenant data was used.
- `git diff --check` passed. The baseline comparison found edits in two previously modified files, the tenant usage and daily usage repositories. Earlier changes in both files were retained. No release was performed.
