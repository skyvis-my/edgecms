# EdgeCMS cloud cost and performance handoff

## 10 ms CPU qualification, 12 December 2026

**Cached reads passed the paced sample. The full workload failed.**
The requested target is strictly below 10,000 microseconds of CPU for every
Worker invocation. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)
separate CPU from time waiting on I/O. Network latency remains above 10 ms.
No runtime cutoff was added. A cutoff could terminate legitimate sign-ins or
writes. This read and authentication sample cannot certify unmeasured writes,
uploads, AI, queue consumers, scheduled jobs or production.

- Hosted [PR 197](https://github.com/skyvis-my/edgecms-saas/pull/197) merged as
  [`c8e4a62`](https://github.com/skyvis-my/edgecms-saas/commit/c8e4a62eb7becfa66e3d444dfca8aaa85c17156f)
  after the [final PR check](https://github.com/skyvis-my/edgecms-saas/actions/runs/48929053076)
  passed. Its Git tree matches the tested head exactly.
  [Main CI](https://github.com/skyvis-my/edgecms-saas/actions/runs/48937690125),
  [SBOM](https://github.com/skyvis-my/edgecms-saas/actions/runs/48937690123) and
  [staging and production deployment](https://github.com/skyvis-my/edgecms-saas/actions/runs/48937690315)
  passed. Neither environment had pending migrations. Cloudflare served the
  merged revision at 100% on staging (`6d87d8bc-0765-4980-91f5-00f35cc478fd`)
  and production (`fd350814-ff39-4529-922f-17747733da39`). Both passed nine
  mocked admin flows and live revision checks without retries. UAT also
  passed the signed-in viewer check. CPU measurements below are from UAT
  before the merge.
- **Duplicate deployments.** Workers Builds deployed the same revision to
  both environments before GitHub Actions. Its production job uploaded the
  Worker but lacked route access. GitHub Actions completed deployment and
  verified the live revision. The three production route bindings matched
  the configuration. The public health check, admin shell and script returned
  HTTP 200. The preceding Worker versions already contain this merge.
  The pre-merge production version was `de445baa-014b-458f-b61a-ab306b7ab25b`.
  The release provider settings and permissions were left unchanged.
- The pre-merge UAT revision `8483b3294d28a455212a56cdd491784b6fac20af`
  passed local release checks, coverage and 22 benchmarks.
  [Hosted CI passed](https://github.com/skyvis-my/edgecms-saas/actions/runs/48917703817)
  on the deployed revision with no unresolved review threads at handoff.
  The staging deployment reported no pending migrations. Cloudflare reported
  `492f4ab2-9bbf-4227-bffd-fc13c07774d4` at 100%, and live health returned
  the same revision. The previous UAT version was
  `22c0e1fd-2a29-486e-8342-c85a8ab2d3b7`.
  The separate website edits in the development checkout were excluded.
  Nine mocked flows, live health and live viewer sign-in and entries read
  passed without retries. The owner probes verified the real workspace role.
- [Public PR 64](https://github.com/skyvis-my/edgecms/pull/64) passed six
  checks and merged as `9fd3d2d6`. Its source tree matches the tested head.
  [Public main CI passed](https://github.com/skyvis-my/edgecms/actions/runs/48917947055).
  The independent local version is `b92ca04a`. Both passed `check:all`,
  build, release, coverage and nine browser smoke checks. External consumers
  used the repository's TypeScript 5.9.3. Bun measured lines and functions.
- The hosted Worker now separates public variants by tenant URL, channel,
  locale, origin, perspective and Accept. Only public REST content ignores
  `utm_*`, `gclid` and `fbclid`. Filters, projection, pagination, cache busts
  and other query bytes are retained. The original request still reaches the
  application on a miss. Credentials, cookies, signed routes, preview and
  private responses bypass sharing. Stored copies exclude tracing, timing,
  quota and D1 session metadata. Existing TTLs and purge tags are preserved.
  A new cache key namespace makes old ambiguous entries unreachable.
- All three versions reuse scoped parameterized stats statements, limit the
  auth adapter to its own tables, and use Better Auth's native workerd scrypt
  implementation with unchanged password parameters. The hosted dashboard
  also reuses the plan while fetching current rows. There is no new cache of
  passwords, authorizations or signed-in responses. A repeated SQLite fixture
  went from 1,500 preparations per 1,500 calls to zero after warm-up.

### Maximum observed Worker CPU in ms

The [qualification data](./worker-cpu-qualification-2026-12-12.json) includes both
181-call UAT samples, deployment identity, response hashes, client timings
and the time intervals used for Cloudflare GraphQL. Run from Singapore with
one request at a time. The baseline was `3a6e1c9`, the candidate `8483b32`.
Every timed response hash matched its baseline. Initial cache fills count.

| Group | Calls per revision | Baseline max | Candidate max | Under 10 ms |
|---|---:|---:|---:|---|
| Partner home and campaign URLs | 48 | 23.781 | 20.984 | Fail |
| Release article list | 32 | 14.592 | 10.741 | Fail |
| Liveness | 32 | 0.206 | 0.385 | Pass |
| Password sign-in | 1 | 354.891 | 110.441 | Fail |
| Session | 1 | 6.465 | 5.751 | Pass |
| Memberships | 1 | 7.659 | 5.463 | Pass |
| Access-token issuance | 1 | 13.710 | 9.087 | Pass |
| Tenant owner stats and dashboard | 64 | 16.200 | 10.624 | Fail |
| Sign-out | 1 | 20.185 | 16.144 | Fail |

The 16 distinct campaign URLs went from 0 hits to 16. Across 80 public content
GETs per build, 62 hit before and 78 hit after. Candidate client p95 improved
for campaigns (88.41 → 30.55 ms), stats (134.52 → 85.83) and dashboard
(89.48 → 57.58). It rose for home (73.12 → 91.58) and list (25.92 → 28.94).
Each auth operation has one observation. These are diagnostic samples.

Post-deploy, 96 of 96 paced anonymous GETs hit cache, with 96 distinct traces
and request IDs. Maximum CPU was **2.200 ms**, maximum Worker wall time
14.359 ms and maximum client elapsed time 184.38 ms. Live checks also
confirmed HEAD, cookie and no-store bypass, separate fills and hits for two
origins, retained tags and no replayed rate counters or timings.

### Repeat the check

Use the approved UAT account with a non-super-admin owner role. Verify the
revision at `/api/health` and leave at least two seconds between groups.
Read `/api/tenants/partner/public/pages/home?locale=en` 32 times, then 16
times with distinct campaign parameters. Read the release smoke article list
and `/api/health/live` 32 times each. Sign in and verify session, memberships
and tenant-scoped token. Read tenant admin system stats and dashboard 32
times each, then sign out. For the separate warm run, prime both public
paths with eight total reads and alternate 96 calls at 90 ms spacing after
each response, with a campaign parameter on every other home call.

Query Cloudflare `workersInvocationsAdaptive` for the staging Worker over
each UTC window, rounded out to whole seconds. Collect `max.cpuTime`,
`sum.requests`, `sum.errors`, version, outcome and HTTP status. Adaptive
counts differed in some subwindows. The two adjacent home groups and the
two adjacent owner groups are each evaluated together on both builds.
All nine grouped counts matched. A separate unpaced burst recorded 97
invocations for 96 client reads and is retained as inconclusive. Matching
counts help detect contamination but cannot prove full event coverage.

```bash
receipt=docs/worker-cpu-qualification-2026-12-12.json
bun scripts/check-worker-cpu.ts "$receipt" warm       # exit 0
bun scripts/check-worker-cpu.ts "$receipt" candidate  # exit 1, five groups over budget
bun test --isolate scripts/check-worker-cpu.test.ts
```

The offline check rejects missing or mismatched counts, wrong versions,
unsuccessful requests and maxima at or above 10 ms. It does not change the
live Worker. Further work needs separate profiling of uncached delivery,
sign-out audit work and sign-in. Do not cache password verification or
weaken verification to pass a CPU budget.

## Previous qualification, 12 December 2026 at 01:18 UTC

**Functional UAT passed. The system-wide 5% target remains unverified.**
[Cloudflare's lowest Workers plan](https://developers.cloudflare.com/workers/platform/limits/)
allows 10 ms of CPU per HTTP invocation, 128 MB per isolate, 100,000 requests
per day and one second of startup time. These are ceilings. The documented
2.2 ms average is workload-dependent. Neither these limits nor
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
provides a minimum cost, CPU, memory or network latency for a CMS operation.
A p95 below a ceiling can still hide violations in the remaining 5%.

Read-only [Worker analytics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)
for production on 11 December UTC recorded 53 successful fetches, zero errors,
11.434 ms median CPU, 31.024 ms p95 CPU, 27.60 MB p95 isolate memory and
572.096 ms p95 Worker wall time. One cron invocation was counted separately.
This is the pre-release service. The aggregate gives no production route mix,
payload distribution, concurrency or hit ratio. The sample already exceeds
the Free CPU allowance. No plan change or projected bill saving is justified.

[Qualification data](./cloud-cost-qualification-2026-12-12.json) contains
revision IDs, SQL and plans, local trials, route timings, time windows,
Cloudflare aggregates and the clean release and live revision checks. All
times below are in ms and memory is in decimal MB unless stated otherwise.

### Release state

- Local lineage `3614732b` stays on local main. Its historical origin is unavailable.
  The independent public clone was fast-forwarded to the verified public merge.
- [Public PR 63](https://github.com/skyvis-my/edgecms/pull/63) merged as
  `6aa5d557` after six green checks. Its tree matches tested head `38e2af1e`.
  [Main CI passed](https://github.com/skyvis-my/edgecms/actions/runs/48911844804).
- [Hosted PR 197](https://github.com/skyvis-my/edgecms-saas/pull/197) was a
  draft on `perf/worker-query-cost` during this earlier UAT run.
  [Hosted CI passed](https://github.com/skyvis-my/edgecms-saas/actions/runs/48912002563/job/150429593799)
  on the deployed revision with no unresolved review threads at handoff.
  The staging-only path deployed `3a6e1c9a581019062f882e18c7e18f22ffc64e4a`
  to [UAT](https://edgecms-api-staging.cheongnanfeng.workers.dev/api/health).
  Cloudflare reported version `22c0e1fd-2a29-486e-8342-c85a8ab2d3b7` at 100%.
  The health revision matched. The pre-work rollback version was
  `f4a24bc2-9b21-42d6-89d7-6793fdd2e5f8`. Recovery preflight passed and
  there were no pending migrations. No production deployment, schema, plan,
  retention, CDN rule, purge policy or auth lifetime changes.

### What changed

- The stats query seeks by the tenant's collection IDs, including legacy rows
  with a null entry tenant ID. Public and local summaries separate all-tenant
  and tenant cache keys. Hosted `apps/api/src/system/system.repository.ts`
  computes fresh counts, active storage and latest webhook results in one
  statement. The first candidate's slower owner requests prompted this change.
- In `apps/api/src/ai`, simple scoped edits use fewer schemas and tools.
  This is a prompt heuristic. Ambiguous edits retain the broader context.
  Command generation caps output, disables SDK retries and uses the mid tier
  for automatic heavy requests unless `AI_ALLOW_HEAVY=1`. Cold-start cache
  warming requires `EDGE_CACHE_WARMING=1`. Monitor output quality and
  transient failures. No paid model evaluation was included.
- Fallback search reads one scoped candidate pool, reuses embedding memory
  and keeps only the top results. The code avoids embedding calls without
  a usable index. Visibility checks and deterministic tie order remain.
- Public media reuses verified single-range R2 responses and reports slice
  length. The scheduler avoids identical queue writes. Hosted Worker cache
  access is limited to eligible public GET and HEAD requests.
- The local and public auth paths removed a stale isolate revision cache.
  Independent reads overlap during token minting. Additional KV reads are
  possible in exchange for cross-isolate freshness at the binding.
- Browser-safe editor data in `packages/schemas/src/editor.ts` avoids loading
  the dynamic compiler under CSP. Tenant routes in `apps/admin` preserve
  active queries on same-workspace navigation and skip speculative switches.
  Tests cover scoped offline replay. The hosted release guide link received
  a persistent underline after the accessibility check flagged it.

### Measured local work

Run `bun scripts/profile-cloud-cost.ts [source-directory]` from this root.
The same driver compared `ab58059e` and `3614732b` in five alternating
fresh-process pairs using Bun 1.4.4 and SQLite. Each operation had 12 warm-ups.
The table gives medians across processes of mean CPU per call, nearest-rank
p95 elapsed time and process RSS after the operation. RSS includes previous
operations and fixture setup. Worker memory is measured separately below.

| Operation | Calls per process | Statements per call | CPU | Elapsed p95 | RSS |
|---|---:|---:|---:|---:|---:|
| Tenant stats | 50 | 2 → 1 | 4.870 → 0.519 | 4.995 → 0.460 | 57.51 → 61.11 |
| Scoped system prompt | 100 | 2 → 1 | 0.454 → 0.166 | 0.263 → 0.088 | 67.96 → 66.31 |
| Search over 500 candidates | 30 | 6 → 1 | 44.303 → 9.343 | 42.485 → 9.359 | 85.75 → 69.04 |

Local Miniflare D1 executed the emitted stats SQL on 50,000 published
entries in 100 collections. Half the entry tenant IDs were null. It read
**100,021 → 10,082 rows (89.9% fewer)** and returned the same 20 collections
and 10,000 entries for this tenant. The 82 extra reads are 0.82% of the
qualifying rows. That reference only applies to this direct counting fixture.
Dashboard and ranked search result hashes matched. Serialized prompt size
fell from 16,505 to 3,707 bytes. Actual tokens and charges were not measured.

### Hosted UAT workload and results

One sequential client through Singapore (SIN), with no fixed request rate.
The first three routes had 12 warm-ups and 40 measured GETs each. The last
two had four warm-ups and 20 measured GETs each using a verified workspace
owner without super-admin rights. Each version completed all 204 requests.
Both owner response hashes matched across versions. The table shows client
p95 through body consumption with warm-ups excluded. This is a diagnostic
mix. The three public repeats are reported in order.

| Route | Body bytes | Baseline `6b201eb` | First `4875d42` | Final `3a6e1c9` | Final repeats |
|---|---:|---:|---:|---:|---|
| Partner home | 1,758 | 70.19 | 52.35 | 80.40 | 49.58, 49.92, 62.56 |
| Release article list | 274 | 23.56 | 21.15 | 28.03 | 26.31, 22.38, 29.93 |
| Liveness | 15 | 22.89 | 19.20 | 21.41 | 17.37, 16.58, 21.46 |
| Owner stats | 50 | 104.68 | 127.08 | 79.52 | — |
| Owner dashboard | 223 | 71.96 | 83.05 | 47.18 | — |

All 240 measured content responses in the three repeats reported
`CF-Cache-Status: HIT`. Liveness had no cache status. The original trials did
not capture this header. Cached application headers can describe the original
fill, so they cannot establish the baseline hit ratio. The slower first final
public run and variable repeats do not establish a public speedup.

| Worker group, including warm-ups | Requests per window | CPU p95 | Isolate memory p95 | Worker wall p95 |
|---|---:|---:|---:|---:|
| Public and liveness | 156 | 1.212 → 1.266 | 27.07 → 20.78 | 4.570 → 6.728 |
| Owner stats and dashboard | 48 | 5.065 → 4.724 | 56.43 → 63.55 | 54.807 → 35.880 |

Cloudflare's adaptive aggregates count all traffic in the UTC windows. The
first final public window and the first two repeats reported 61, 169 and
144 requests. Only the third repeat matched 156 after spacing out the
revision check. All windows are retained. The owner windows matched on each
version. These observations do not isolate causality or peak memory under
concurrency. The increase in owner memory and public Worker wall time need
further investigation before any production performance claim.

Hosted admin JavaScript fell from 2,520,308 to 2,402,688 bytes. Initial
preload was 257 KB gzipped against a 290 KB budget. The raw Worker build
still warns at 4.45 MiB against the repository's 3 MiB warning threshold.
Wrangler reported a 1,045.76 KiB compressed upload and 116 ms startup.

### Verification and remaining work

- Local and public gates passed with `bun run check:all`, `bun run build`,
  `bun run check:release`, `bun run check:coverage` and nine Playwright PRD
  smoke tests each. Public packed-consumer verification used the repository's
  TypeScript 5.9.3 in the temporary consumer parent. The ambient Bun cache
  selected 5.5.4 and caused the earlier failure. No checks were skipped.
- Hosted `bun run check:agent --scope release` passed on the clean deployed
  SHA. Coverage, ten accessibility flows, nine local smoke cases, bundle
  budget and 22 benchmarks passed during qualification. The final test-only
  commit corrected tenant paths in the benchmark fixture. Bun coverage
  measured lines and functions. Staging used
  `bash scripts/deploy-hosted-local.sh staging --deploy` and
  `bun scripts/hosted-release-preflight.ts verify staging <sha>`.
- On the deployed build, nine mocked PRD flows, one real API check and one
  real viewer sign-in and entries read passed on Chromium with zero retries.
  Separate live owner reads supplied the timings above.
- For a system-wide claim, measure a representative route and job mix,
  concurrency, cache misses, writes, media, queues and model usage, and
  define workload-specific lower bounds. Profile the high-CPU production
  requests and isolate memory under load before considering a cheaper plan.
  No change to quota, retention or production is implied by these results.

---

## Earlier audit and operational notes

The following sections describe the previous baseline. The release state
and measurements above supersede them.

## 0. Repo topology — read before pushing anything

- The historical local main and `skyvis-my/edgecms:main` have no common
  ancestor. The old `NanFengCheong/edgecms` remote returned 404. Keep
  histories separate and port against the current shapes of each repository.
- `skyvis-my/edgecms-saas` is a separate fork/repo (`saas` remote here);
  untracked dirs `edgecms-public/` and `edgecms-saas/` are separate clones.
  Keep them out of commits (`git status` noise + lint warnings from them are
  pre-existing, ignore).
- The port was built in `/tmp/edgecms-cost-merge`. The durable public
  source is now in `edgecms-public/` on main.

## 1. Where the work stands

### Local lineage (this repo, `main`, unpushed)

| Commit | Scope |
|---|---|
| `9f954dcd` | Image transforms: canonical-size snap, drop `format=json`, `Vary: Origin`; admin optimizer drops AVIF duplicates + duplicate-edge variants |
| `817ab149` | Cron `*/30` deleted (cache_tags→nightly, prune-light removed); `storeCacheTags` insert-or-ignore; KV-hit embedded-TTL cap + L1-before-put + content L1 300s; audit payload trim; exhausted-scan gate; dashboard KV cache 60s |
| `57f90b00` | Queue retries 5→3, no payload rewrites per attempt; AI retry/temp/cacheTtl/caps/usage; RAG binding-first + contentHash guard; x402 dead KV read removed |
| `1b50071d` | Tenant L1 30s + anonymous-session skip; cookie-cache `set-cookie` propagation; revision-read L1 60s; rate-limit KV writes 1s→5s; `request_completed`→debug; warming default-off (`EDGE_CACHE_WARMING=1`); rename no-op guard; immutable `_headers` |
| `de93bfb8` | CI: `skip_release_gate` input for deploy/publish callers |

### Live repo (skyvis-my/edgecms)

- [Public PR 63](https://github.com/skyvis-my/edgecms/pull/63) is merged.
- Original port on top of upstream `482cda71`: media slice +
  storeCacheTags fix, queue retries/payload, x402 KV read, audit trim,
  dashboard cache, cookie propagation, anon-session skip, since-removed revision L1,
  request_completed debug, warming gate, rename guard, `_headers`,
  AI registry/service changes, RAG hoist+hash, KV embedded-TTL/L1-first,
  content ceiling 300s.
- **Not ported (upstream equivalent or absent — verified, skip):**
  tenant-slug isolate L1 (upstream has a deliberate 2s version in
  `tenant-cache.ts`), cron changes (upstream has no cron triggers),
  CI release-gate dedupe (no deploy workflows upstream), schedule-intents
  exhausted gate (no such report upstream), rate-limit interval (upstream
  persist design differs).

## 2. How the audit was run (repeat this pattern)

20 read-only audit slices were delegated in parallel (Muse Ember across three
providers: `cursor`, `muse`, `opencode`), one per CF billing surface: cron
invocations, Workers CPU, D1 reads, D1 writes, KV ops, public edge caching,
R2 ops, media processing, Vectorize/embeddings, Queues, webhook delivery,
Durable Objects, AI tokens, AI ceilings, observability/logs, static assets,
auth sessions, retention growth, staging idle, bundle/CI.

Each slice brief demanded: ranked levers with billing unit + `file:line`
evidence + exact minimal change + tenant-isolation risk, plus
already-minimal verdicts and a top-1 ship-first. All slices were read-only
(shared checkout) so 20 agents could not collide on edits; the parent then
implemented the agreed safe wins and updated the pinning tests.

Cost depends on included quotas, actual usage and separate service charges.
Track operations, bytes, tokens and invoice deltas independently.

## 3. Deferred levers — continue here (ranked)

Owner/ops decisions first (no code until answered):

1. **Public caching**. Hosted `apps/api/src/main.ts` already uses the
   Workers Cache API. Verify the actual deployment and purge path before
   proposing zone rules, including query keys, authorization and rate limits.
   A Workers Cache API hit still runs the Worker.
2. **CDN TTL 300→3600** (`DEFAULT_CDN_TTL` in public service): gated on
   confirming `cdn_purge_skipped_total = 0` in prod (purge silently skips
   when `CF_API_TOKEN`/`CLOUDFLARE_ZONE_ID` unset). One constant.
3. **Account plan**. No downgrade is qualified. Check full-account usage,
   feature eligibility and per-invocation CPU before proposing a plan change.
4. **Retention wiring (owner-gated)**: `pruneAppendOnlyTables` exists and is
   tested but unwired — wire `change_log` (90d/keep5000) + `audit_log`
   (365d/keep1000, compliance call) + `schema_snapshots` into nightly cron;
   add indexes `audit_log(timestamp)`, `schema_snapshots(tenant_id,created_at)`,
   `ai_import_sources(purged_at,expires_at)`, `webhook_deliveries(status,created_at)`
   via **new** migration only (frozen-file rule — never rename migrations,
   see `AGENTS.md`). `processed_commands` ledger prune stays disabled until
   the offline replay window is bounded (pruning a key = double-execution
   on replay).

Remaining engineering topics from the first audit

5. **AI tenant budgets**. Define usage policy and concurrent accounting
   before enforcing daily per-tenant quotas.
6. **Prompt narrowing** shipped for simple scoped edits. Assess multilingual
   requests and cross-collection commands before expanding it.
7. **Tier routing** now defaults to a mid-tier ceiling for inferred heavy
   commands. Check quality and retry rates before changing this default.
8. **Search** now reads a single scoped fallback pool. Vector overfetch and
   bulk indexing are separate follow-ups requiring recall and cost evidence.
9. **Dashboard** uses the collection index without relying on non-null entry
   tenant IDs. Further pagination or schema changes need separate benchmarks.
10. **R2 orphans/dedup**: tenant-delete step 4 logs-and-leaks (loop
    `hardDelete` pages instead); GC-abandoned keys requeue after 7d;
    AI-import rollback must enqueue to `r2_gc_outbox` before delete;
    content-hash dedup needs `assets.content_hash` + `(tenant_id, content_hash)`
    index **and** a live-ref check before any inline R2 delete (shared keys).
    GC drain caps (50/15min) → loop to convergence like retention prune.
11. **Media follow-ups**: stored-variant-first before edge transform in
    `getAssetVariant`; drop `large` stored variant (serve via `cf.image`);
    cap `MAX_ASSET_VARIANTS` 10→4; base64 round-trip elimination (Blobs —
    needs offline-queue IDB rework, medium risk). Verified single ranges now reuse the first read.
12. **DO PublishScheduler**: presence-gate `/remove` fetches (skip arms with
    no intent row); no-op queue saves are already skipped.
13. **Auth/session posture (explicit owner decision)**: cookie-cache
    `maxAge` 300→1800s; access-token TTL 600→3600s; JWT verify cache;
    rate-limiter L1 hoist above lock. Each trades staleness/revocation lag
    for ops — do not ship unasked.
14. **Snapshot raw-response path**: retain payload-only serialized string at
    put; KV-hit returns `new Response(raw)` bypassing parse+stringify.
    Medium seam change (service/controller return contract).
15. **Public 404 negative cache**: collection-not-found → `CDN-Cache-Control:
    public, max-age=60` (browser stays no-store). Small.
16. **Relation-snapshot caching** (high risk, last): relation payloads are
    `no-store` forever today. Caching them needs target ID tags embedded at
    finalize + adversarial unpublish test. Visibility-leak class bug if wrong.
17. **CI (upstream)**: `actions/cache` for bun install cache + Playwright
    chromium; consume CI-built `admin-dist` artifact in deploys instead of
    triple-building; consider splitting e2e-smoke suites into parallel jobs.
18. **Observability**: `[observability]` block with `head_sampling_rate`
    (prod only, and only together with the debug downgrade — sampling drops
    errors too). Analytics Engine stays owner-gated/commented.

## 4. Traps discovered (save yourself the hours)

- **`bun test` needs `--isolate` always** (`bunfig.toml` isolate is ignored
  by bun 1.4.4; `mock.module` leaks between files otherwise). Range: targeted
  suites are fast; full API suite ~40s.
- **Module-level L1 caches leak across tests** that reuse ids/slugs. Key them
  by binding identity (`WeakMap<KV|D1, Map<…>>`) — prod has one binding per
  isolate, tests mint fresh mocks. Flat Maps caused cross-test contamination
  in auth-revision and tenant-cache suites.
- **Session-mocked request tests need a credential header**: tenant
  middleware now skips `getSession` entirely when neither `authorization`
  nor `cookie` is present. Tests that mock session resolution must send one.
- **`storeCacheTags` tag sets are deterministic** per snapshot key
  (`generateCacheTags(collection.id, entryId, locale)`), which is what makes
  insert-or-ignore safe. If tag derivation ever becomes data-dependent,
  revisit.
- **`*/…` inside a block comment terminates the comment** — a cron comment
  once broke `cron-sweeps.ts` builds. Write "30-minute trigger" in prose.
- **Tests pinning old behavior will fail on purpose-built changes** — update
  the assertion to the new contract (with a comment why), don't revert the
  change to satisfy the pin. Every shipped lever here needed 1–5 test updates.
- **PR body needs a `PRD:` line** on skyvis-my/edgecms (check-prd-reference).
  Rerunning a failed check reuses the **stale event payload** body — edit the
  body, then push (even empty commit) for a fresh run. `gh run rerun --failed`
  alone will still fail.
- **T3 `pull_request_create` pushes via the thread's origin** (404 here) and
  fails; use `gh pr create --repo skyvis-my/edgecms`. Link/watch via T3 tools
  with explicit `repository`/`number`/`host` args works.
- **Migration files are frozen** (recorded by filename in prod
  `d1_migrations`, incl. duplicate `0006_*`/`0033_*` sets). New migration
  only; `db:generate` runs the journal check script first (see `AGENTS.md`).
- **`check:release` validates the resolved cron artifact** — any trigger
  change must land in both `wrangler.toml` env blocks and
  `cloudflare.config.ts` `CRON_SCHEDULES`, or the gate goes red.

## 5. Verification commands

```bash
# Local lineage (this repo)
bun run check:all        # typecheck + all tests + lint (the gate)
bun run check:release    # cron/binding artifact validation (GO expected)
(cd apps/api && bun run typecheck)

# Targeted (fast loop while editing)
(cd apps/api && bun test --isolate src/cache/ src/tests/cache/ src/public/ \
  src/webhooks/ src/tests/webhooks/ src/ai/ src/auth/ src/tenants/ \
  src/tests/auth/ src/tests/tenants/ src/system/ src/observability/ \
  src/commands/ src/assets/)
(cd apps/admin && bun test --isolate src/features/assets/)

# Upstream port tree
(cd edgecms-public && bun run check:all)   # use repo TypeScript for the packed consumer
```
