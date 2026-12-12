# Cloud-cost optimization — handoff for the next agent

Status as of 2026-12-12 01:12 (+08). Read this first; it records what was done,
where it lives, what was deliberately not done, and the traps that cost time.

## 0. Repo topology — read before pushing anything

- This checkout (`/Users/nanfengcheong/Projects/edgecms`, branch `main`) is
  **22 commits ahead** of its `origin`, but `origin`
  (`NanFengCheong/edgecms`) now returns 404 — the repo moved. Do not try to
  push/pull `origin`; it will fail with "Repository not found".
- The live repo is `skyvis-my/edgecms` (default branch `main`, HEAD at time of
  writing `482cda71`). Local `main` and `skyvis-my/edgecms:main` have **no
  common ancestor** (178 vs 67 commits; upstream did its own perf waves and
  restructured, deleting e.g. `runtime/cron-sweeps.ts`). A blind merge is
  destructive — do not attempt it. Port changes cherry-pick-style, file by
  file, against upstream shapes.
- `skyvis-my/edgecms-saas` is a separate fork/repo (`saas` remote here);
  untracked dirs `edgecms-public/` and `edgecms-saas/` are separate clones.
  Keep them out of commits (`git status` noise + lint warnings from them are
  pre-existing, ignore).
- Port worktree used: `/tmp/edgecms-cost-merge` (branch
  `perf/cloud-cost-minimum`). Recreate if gone:
  `git worktree add /tmp/edgecms-cost-merge -b perf/cloud-cost-minimum FETCH_HEAD`
  after fetching `https://github.com/skyvis-my/edgecms.git main`.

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

- PR #63 "perf: reduce cloud costs to minimum (20-slice audit port)":
  https://github.com/skyvis-my/edgecms/pull/63
  Branch `perf/cloud-cost-minimum`, head `12ca956b` + empty retrigger commit.
- Ported there (2 commits on top of upstream `482cda71`): media slice +
  storeCacheTags fix, queue retries/payload, x402 KV read, audit trim,
  dashboard cache, cookie propagation, anon-session skip, revision L1,
  request_completed debug, warming gate, rename guard, `_headers`,
  AI registry/service changes, RAG hoist+hash, KV embedded-TTL/L1-first,
  content ceiling 300s.
- **Not ported (upstream equivalent or absent — verified, skip):**
  tenant-slug isolate L1 (upstream has a deliberate 2s version in
  `tenant-cache.ts`), cron changes (upstream has no cron triggers),
  CI release-gate dedupe (no deploy workflows upstream), schedule-intents
  exhausted gate (no such report upstream), rate-limit interval (upstream
  persist design differs).
- PR checks at handoff: Build/Lint/Test/Typecheck/Coverage **pass**;
  PRD-reference rerun failed on stale event payload (body edited after run
  started) — fixed by adding `PRD: n/a — …` to the body + empty push to
  retrigger. **Next agent: check PR #63, merge when green, then unwatch.**
- Upstream `bun run check:all` is red on a **pre-existing** failure:
  `packages/runtime` packed-consumer tsc (TS7031 in `auth.middleware.ts`
  macro derive, TS2315 `Uint8Array` not generic in `jwt.ts`/`x402.middleware.ts`
  under consumer tsconfig). Identical errors on clean upstream — do not chase
  it as part of cost work; note it in PRs.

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

Billing truth that shapes priorities (Workers Paid): most levers burn
included-quota headroom, not dollars, until very large volume. The certain
dollar levers are AI tokens, log ingest volume, and high-frequency
rows-read/rows-written paths (dashboard poll, public snapshot miss,
per-request KV/D1 taxes).

## 3. Deferred levers — continue here (ranked)

Owner/ops decisions first (no code until answered):

1. **Zone Cache Rule for public API** (biggest remaining lever, ops-only):
   no `caches.default` in code and `*.workers.dev` never caches. Add a zone
   rule matching `/api/public/*`, `/api/tenants/*/public/*`,
   `/api/tenants/*/api/public/*`, eligible-for-cache, respect existing
   headers, full query string in key (exclude only `utm_*`/`fbclid`/`gclid`).
   Verify `cf-cache-status: HIT`. Pair with a zone rate-limit rule (edge hits
   bypass the Worker limiter by design).
2. **CDN TTL 300→3600** (`DEFAULT_CDN_TTL` in public service): gated on
   confirming `cdn_purge_skipped_total = 0` in prod (purge silently skips
   when `CF_API_TOKEN`/`CLOUDFLARE_ZONE_ID` unset). One constant.
3. **Staging account plan**: check staging CF account (`ce90920b…`) tier in
   dashboard; if Workers Paid, downgrade to Free (verify Vectorize free-tier
   eligibility first). Only lever worth >$0.10/mo at idle; staging usage is
   otherwise ~$0 (433 cron invocations/day ≈ 0.13% of Paid bucket).
4. **Retention wiring (owner-gated)**: `pruneAppendOnlyTables` exists and is
   tested but unwired — wire `change_log` (90d/keep5000) + `audit_log`
   (365d/keep1000, compliance call) + `schema_snapshots` into nightly cron;
   add indexes `audit_log(timestamp)`, `schema_snapshots(tenant_id,created_at)`,
   `ai_import_sources(purged_at,expires_at)`, `webhook_deliveries(status,created_at)`
   via **new** migration only (frozen-file rule — never rename migrations,
   see `AGENTS.md`). `processed_commands` ledger prune stays disabled until
   the offline replay window is bounded (pruning a key = double-execution
   on replay).

Code levers not yet shipped (no owner gate, do in this order):

5. **AI tenant daily token budget** at `generateCommands` choke point
   (tenant-scoped KV counter, env `AI_TENANT_DAILY_TOKEN_BUDGET`). Only
   lever bounding tier-spoofing + retry + prompt-size abuse together.
   Usage fields are now logged (`result.usage`), so it's measurable.
6. **AI input narrowing**: filter collections to `collectionSlug` when given;
   `activeTools` subset by tier (nano: single-CRUD tools only). Est.
   50–75% input-token cut. Risk: no-slug chat needs all collections.
7. **Tier misrouting**: `inferTierForPrompt` substring triggers
   (`transaction`→heavy `qwen3-max`, `bulk|schedule`→mid) are spoofable and
   self-triggered by workflow boilerplate. Cap auto-tier at mid; heavy only
   via env/role opt-in.
8. **RAG topK + batched embeddings**: `topK=min(100,max(limit*3,20))` →
   `limit+5` (slug-filtered) / `limit*3`; batch embed+upsert calls in bulk
   reindex. Also `searchRag` OFFSET-pool fallback → single `LIMIT 500`.
9. **Dashboard query**: after a prod audit proves `entries.tenant_id IS NULL`
   count = 0, replace correlated `EXISTS` with `eq(entries.tenantId, t)` on
   index `(tenantId, collectionId)`; add `(tenantId, createdAt DESC)` for the
   unfiltered entries list; `limit+1` hasNext mode instead of `count(*)`
   per page (keep exact total non-default).
10. **R2 orphans/dedup**: tenant-delete step 4 logs-and-leaks (loop
    `hardDelete` pages instead); GC-abandoned keys requeue after 7d;
    AI-import rollback must enqueue to `r2_gc_outbox` before delete;
    content-hash dedup needs `assets.content_hash` + `(tenant_id, content_hash)`
    index **and** a live-ref check before any inline R2 delete (shared keys).
    GC drain caps (50/15min) → loop to convergence like retention prune.
11. **Media follow-ups**: stored-variant-first before edge transform in
    `getAssetVariant`; drop `large` stored variant (serve via `cf.image`);
    cap `MAX_ASSET_VARIANTS` 10→4; base64 round-trip elimination (Blobs —
    needs offline-queue IDB rework, medium risk); range-request double R2
    GET → slice first stream.
12. **DO PublishScheduler**: presence-gate `/remove` fetches (skip arms with
    no intent row); skip no-op `saveQueue` when queue unchanged.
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
cd apps/api && bun run typecheck

# Targeted (fast loop while editing)
cd apps/api && bun test --isolate src/cache/ src/tests/cache/ src/public/ \
  src/webhooks/ src/tests/webhooks/ src/ai/ src/auth/ src/tenants/ \
  src/tests/auth/ src/tests/tenants/ src/system/ src/observability/ \
  src/commands/ src/assets/
cd apps/admin && bun test --isolate src/features/assets/

# Upstream port tree
cd /tmp/edgecms-cost-merge && bun run check:all   # known-red: packed-consumer (pre-existing)
```

## 6. Suggested next sequence for the continuing agent

1. Land PR #63 (check → merge → verify main CI green → unwatch).
2. Decide the two lineages' future: push local `main` somewhere durable
   (new remote or skyvis fork branch) so the 5 local commits aren't stranded
   on a dead origin. Owner call — do not force-push anything.
3. Ops items 1–3 above (Cache Rule, CDN TTL after purge verification,
   staging plan) — highest $/effort, zero code risk.
4. Levers 5–8 (AI budget/narrowing/tier/topK) — largest variable spend.
5. Re-run one fresh read-only audit slice per surface touched since
   (pattern in §2) before each new implementation wave; update this file.
