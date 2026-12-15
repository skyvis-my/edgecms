# EdgeCMS optimization review, 13 December 2026

All ten methods are implemented locally. Eight apply to PUBLIC and SAAS. GraphQL locale sharing and byte-only asset replacement apply to SAAS. This ranking favors repeatable work removed per request or batch, a narrow module boundary and a low chance of affecting tenant isolation or correctness. Production traffic mix could change the order. The [previous CPU qualification](cloud-cost-handoff.md) still applies. These results do not establish a Worker CPU ceiling.

Twelve Muse Ember 1.1 reviews and five implementation assignments ran across Muse, Cursor and OpenCode. The lead took over plugin startup to preserve native Elysia routing. Code references below use paths relative to each fork's apps/api/src unless noted. The measurements use local fixtures. No live customer data or paid inference was used.

## 1. Fetch webhook state by exact delivery pair

**Implemented.** In both forks, webhooks/delivery-state.ts now owns the claim columns, pair key and batch lookup. The consumer used to load every delivery for the selected events. A migrated SQLite test with two events and two destinations returned all four rows for a two-pair request. It now returns two rows with six fields each. Payload and response body stay out of claim reads. Single lookups use the same columns.

Two parameters per pair allow 50 pairs under the [D1 statement limit](https://developers.cloudflare.com/d1/platform/limits/). A 51-pair test plus a duplicate observed 100 and 2 bindings. A failed chunk leaves its keys available for lazy retry. The existing unique index and claim updates still arbitrate concurrent deliveries. Check queue retries and rows read per delivered message after rollout.

## 2. Index the cache cleanup window

**Implemented, migrations pending.** cache/snapshot.service.ts deletes aged tags in bounded chunks, but the old plans in both forks scanned cache_tags and sorted into a temporary B-tree for every chunk. PUBLIC migration 0038 and SAAS migration 0057 add cache_tags_created_at_idx. Both have a PostgreSQL 0001 counterpart. The updated Drizzle schemas and plan tests cover the same column.

On a local in-memory SAAS database, 50,000 synthetic rows with six-digit ascending timestamps, a midpoint cutoff and a 200-row limit gave a median of 1.410 ms before the index and 0.012 ms after. The 95th percentiles were 1.590 and 0.014 ms. These are 100 warm SELECT samples after five warmups per plan, excluding deletes, network and Worker execution. SQLite allocated 176 additional 4 KiB pages (704 KiB). With 50,000 synthetic rows, PostgreSQL also chose an ordered index scan under default planner settings.

The index adds storage and maintenance on writes. Compare sweep rows read against extra rows written using [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and inspect plans with [EXPLAIN QUERY PLAN](https://developers.cloudflare.com/d1/best-practices/use-indexes/). Schedule index creation around write traffic. Reverting the application can leave the additive index in place.

## 3. Keep full-text searches read-only

**Implemented.** search/fts.service.ts delegates table creation to migration 0036 and the indexing path. A nonempty migrated search now issues one SELECT instead of a CREATE followed by a SELECT. An empty dedicated database returns no matches and logs the existing search warning until first indexing. The first indexing write still creates the table. Tests cover empty and migrated databases with two tenants. No isolate-wide initialization flag can confuse different database bindings. See the [SQLite FTS5 lifecycle](https://www.sqlite.org/fts5.html).

## 4. Define relation projections at the repository boundary

**Implemented.** relations/relations.repository.ts defines populateColumns and derives PopulateRelation from its keys. The resolver and hosted GraphQL loader consume four of eleven fields, preserving source and target IDs, field name and cardinality. Sorting, filters, row caps and full-row single-entry methods stay unchanged. This reduces data transferred and deserialized. [D1 charges by rows read](https://developers.cloudflare.com/d1/platform/pricing/), so the smaller projection alone does not establish bill savings.

## 5. Make runtime bootstrap the sole plugin initializer

**Implemented in both forks.** runtime/bootstrap.ts owns plugin loading and hook timeouts. The Worker build seals one Elysia router. A prototype that constructed a second app after bootstrap failed in local workerd despite passing source tests. The final Worker registers built-in routes once and checks each factory, name and route against the admitted runtime entries before dispatch. Self-hosting bootstraps before constructing its router. Direct createApp consumers needing configured plugins must bootstrap first.

Import and liveness probes read no plugin KV state. Five simultaneous first calls performed one enabled-state read for a one-plugin manifest. Tests cover retry after invalid configuration, KV disablement and first-request routing. Both compiled Workers returned 200 for enabled plugin health with local test credentials, 401 for anonymous access and 404 for an authenticated request to an unconfigured plugin. Static registration means a known disabled route can require authentication before its availability check. PUBLIC's raw bundle exceeds the local 3 MiB warning but remains under the 5 MiB gate. See [Worker startup limits](https://developers.cloudflare.com/workers/platform/limits/).

## 6. Give collection requests one tenant-aware owner

**Implemented in both forks.** In apps/admin/src/features/collections/api/collections-api.ts, a tenant-specific query key and the request carry the same slug. The sidebar pins the route tenant. The identifier fallback joins the list fetch already in flight. SAAS WorkspaceSetup shares that query, retains response validation and keeps its 60-second freshness setting. Concurrent list and fallback observers produced one list request. Tests also change tenants mid-request with matching collection IDs. See [TanStack Query key guidance](https://tanstack.com/query/latest/docs/framework/react/guides/query-keys).

## 7. Share locale lookups within one GraphQL execution

**Implemented in SAAS.** graphql/graphql.controller.ts supplies a new cache for each execution. graphql/graphql-schema.builder.ts shares the pending and completed lookup among singular, singleton and list aliases for the same database, tenant and locale. Session-bound and unrecognized handles bypass sharing. Tests verify one service call for matching aliases, independent calls for different scopes, and a fresh lookup on the next execution. Existing isolate caching can already cover sequential reads, so service call counts do not establish D1 savings. See [DataLoader request scoping](https://github.com/graphql/dataloader).

## 8. Reuse variant metadata after successful uploads

**Implemented in both forks.** PUBLIC assets/assets.service.ts and SAAS media/media.service.ts reuse the byte-free variant rows passed to storage. The service still checks the current asset by tenant and deletion state because an [inserted row](https://www.sqlite.org/lang_returning.html) cannot reflect later changes. This reduces post-upload reads from two to one and preserves concurrent deletion, rename and privacy changes. Tests also check rollback and that binary data stays out of the response.

## 9. Avoid embedding unchanged asset descriptions

**Implemented in SAAS.** media/media.service.ts opts into reuse only for replacements with unchanged filename and MIME type. After the tenant AI check, media/vector-search.ts compares the stored vector ID, complete metadata, model and input format version. A hit uses one [Vectorize lookup](https://developers.cloudflare.com/vectorize/reference/client-api/) and avoids embedding and upsert. New uploads and renames incur no extra lookup. Missing, stale, legacy and unavailable vectors still trigger indexing. Tests use mocked inference. No live billing change was measured.

## 10. Preserve rate-limit counts when KV lags

**Implemented in both forks.** PUBLIC auth/rate-limit.middleware.ts and SAAS cache/rate-limit.ts keep the existing best-effort distributed policy. After a KV read, the limiter checks the active local count and accepts a higher remote count. A stale miss cannot erase local progress. Failed writes no longer double-charge the request. KV expiration respects the 60-second minimum while resetAt controls admission.

In a 100-request test with stale reads and a limit of three, the limiter performed three gets and three puts. Eight concurrent reads observing eight prior charges under a limit of ten admitted two more in one isolate. The benchmark harness starts a fresh counter window every 20 requests outside timed execution, preserving response assertions, all samples and time budgets. Enforcement has separate concurrency and outage tests. Allowed traffic still pays for KV operations. [KV is eventually consistent](https://developers.cloudflare.com/kv/concepts/how-kv-works/), so independent isolates can still overshoot. A strict cross-location quota would require coordinated accounting. [Location-specific limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) cannot supply that guarantee alone.

## Verification and rollout

Both fork roots passed `bun run check:all` and `bun run build:admin`. The API workspaces passed `bun run build:worker` and `bun run hosting:build`. The final PUBLIC check reported 2,684 API and 863 admin tests passing. SAAS reported 3,632 API, 1,232 admin and 29 website tests passing. Targeted `bun test --isolate` runs included the in-process benchmark contracts in both forks, including the SAAS benchmark excluded from its normal gate. Existing lint warnings remain.

Local workerd and the built Bun hosting servers passed liveness and plugin checks. The hosting probes used temporary SQLite databases and local test identities. A separate migrated SQLite replacement exercise with mocked storage and inference observed one initial embedding, no new embedding for the same metadata and one new embedding after rename. The PostgreSQL check applied each incremental migration twice against its baseline cache_tags definition in an isolated local instance. It did not qualify the entire hosted stack.

Before any release, qualify the exact candidate and migration path, then compare queue reads and retries, cleanup rows read and written, search warnings and Worker CPU against the same workload. No deployment, live schema change or production savings claim is part of this review.
