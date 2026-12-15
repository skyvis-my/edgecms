# Hosted optimization review, wave 7

The pass covers the hosted API and admin. Nine Muse Ember implementation assignments and three independent review assignments ran across Muse, Cursor and OpenCode. Focused tests and a second inspection followed each group of changes. The parent integration pass used SQLite, the local D1 binding and the built Worker. No P0 incident was demonstrated.

## Ranked findings and fixes

| Rank | Priority | Area | Evidence and outcome |
| --- | --- | --- | --- |
| 1 | P1 | Approval history | Replacing a workflow deleted stages and their attached decisions through cascading foreign keys. A regression test reproduced a missing rejection. Saving now archives the prior definition and assigns a new ID to the replacement. The original board keeps its decision, note and publication gate. |
| 2 | P1 | Release creation | The application previously caught a failed stage insert and kept the release, which could leave only its simple approval flag. The release row and required stages now commit together. An injected failure left no release in SQLite or local D1, and a successful retry still required review. |
| 3 | P1 | Approver scope | A mismatched approver record could appear in a tenant's workflow and confer decision rights on its board. One tenant-filtered query now supplies approvers for workflow, board and pending reads. Tests verify the mismatched role is excluded. |
| 4 | P1 | Workflow save | Failed approver writes could leave an incomplete definition. Saving stages and approvers in one transaction preserves the original active workflow on failure. Duplicate normalized slugs and repeated approvers fail validation before any writes. |
| 5 | P2 | Workflow SQL | A supported 32-stage workflow with 32 approvers per stage originally executed 2,120 statements. The new path uses one batch of 70 statements and two summary queries, excluding the separately mocked lifecycle audit. Seeding 32 approvals takes four insert statements. |
| 6 | P2 | Approval reads | Active workflow summaries reuse the fetched workflow and take three reads instead of four. Boards without stages skip membership lookup. The shared approver projection retrieves just stage, kind and reference. |
| 7 | P2 | Approval page requests | The dashboard already contains the workflow. Reusing it removes one mount request. Refresh skips the board when no release is selected, avoiding a request with a null ID. |
| 8 | P2 | Environment credentials | Key lookup now returns at most one tenant-scoped identity, with only ID and slug. Tests cover wrong tenants, global scope and failed lookups. Driver errors are sanitized. The existing index still permits a scan within the tenant. |
| 9 | P2 | Incoming environment pushes | Four entries spanning two collection slugs take two collection lookups. The request-local map also reuses successful collection writes and evicts failed writes. |
| 10 | P2 | Entry validation | Localized validation moved to a dedicated module with existing exports retained. A set accelerates larger locale lists and one pass checks required values and field types. The synthetic 20-field, 200-locale case fell from 0.471 to 0.062 ms. Small lists showed little difference. |
| 11 | P2 | Settings edits | Background refetches with identical locale data no longer erase unsaved edits. The form resets when the tenant or locale catalog changes. |
| 12 | P2 | Offline components | The optimistic item and offline result share one ID per submission. The integration test resubmits the same input and verifies a fresh second ID. |
| 13 | P2 | Component deletion | Delete controls wait for the pending mutation. The repeated-click test records only one request. All component delete buttons pause for that interval. |
| 14 | P2 | Connector receipts | Independent KV reads run concurrently in catalog order. A delayed fixture took 17 ms versus 67 ms. The number of reads stays the same. |
| 15 | P2 | Connector catalog | Copies of the three nested arrays prevent a caller mutating a catalog response from changing subsequent responses. |
| 16 | P3 | Metric counters | One registry replaces two mirrored stores. The shared 2,000-series cap also covers direct registry calls. Tests verify visibility across both entry points. |
| 17 | P3 | Log redaction | A single bounded cache stores the redaction decision for repeated field names. A 600-key test crosses the 256-key reset boundary. Message-text redaction remains separate. |
| 18 | P3 | Admin layout | Only fixed headers listen for scroll changes. Sidebar filtering avoids rerendering unrelated navigation and user controls, with the active tenant passed explicitly to keep links current. |
| 19 | P3 | Settings navigation | The mobile selector follows the router pathname, including history navigation. It no longer mirrors the initial route in local state. |
| 20 | P3 | User directory | One set replaces an email-list scan per user. String dates are parsed once and invalid strings retain the epoch fallback. Tests cover role and date outputs. |

## Re-audit and tradeoffs

The [D1 statement limit](https://developers.cloudflare.com/d1/platform/limits/) permits 100 bound parameters. The repository groups 11 stages, 16 approvers or nine pending decisions per statement. [D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/) commit as one transaction. The local D1 exercise used 1,024 approvers, verified replacement history and injected failures in both the workflow and release batches. The underlying [SQLite foreign-key behavior](https://www.sqlite.org/foreignkeys.html) explains why deleting referenced definitions removed decisions.

Workflow IDs change on save. Archived definitions and assignments remain available to existing releases, including their original approval rules. This consumes storage and does not restore previously deleted data. The immutable KV payload is stored before the database transaction and may remain until its configured expiry after a database failure. Notifications and lifecycle audit recording are separate from the database batch. No new migration or deployment was made.

The admin audit also checked unchanged catalog refetches, tenant switching, and an offline input reused for another submission. Independent reviews covered approval persistence, admin integration, and the remaining API modules. A subsequent caller audit identified the release creation rollback gap in item 2 and added a new fault-injection test. The [workflow guide](../edgecms-saas/docs/public/approval-workflow.md) documents the save behavior.

Timing figures are local measurements. [D1 billing](https://developers.cloudflare.com/d1/platform/pricing/) measures rows read and written. Fewer SQL statements alone cannot establish a production cost reduction.

## Final verification

- The first combined `bun run check:all` passed with 5,653 tests. After the release rollback fix, the approval and release suites passed 108 tests, then `bun run check:all` passed with 5,654 tests including 3,779 API and 1,327 admin tests. The lint step reported nonblocking warnings.
- `bun run build:admin`, `bun run check:bundle` and `bun run build:worker` passed. Initial preload was 147 KB compressed against a 190 KB budget.
- Local Worker checks covered health, pagination, anonymous requests, scoped keys, denied operations and cache headers. Local D1 verified two successful saves, the release write and both rollback cases.
- `git diff --check` passed. Five previously modified files received additional edits in approvals and release creation. The comparison against the initial snapshot found no other changes to those pre-existing modified files. The public fork was left alone. Production and live PostgreSQL were not exercised.
