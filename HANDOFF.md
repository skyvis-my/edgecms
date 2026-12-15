# EdgeCMS audit/fix goal — handoff (2026-12-11)

## Goal and status

Standing goal (98%, active): constantly audit and fix all P0–P3 issues across
`edgecms` (MAIN, this repo), `edgecms-public` (PUBLIC), `edgecms-saas` (SAAS);
optimize CPU/memory/DB/API performance; fix highest severity first with
`check:all` verification; continue in waves until no P0–P3 remain or blocked.

Tickets 15–59 are complete and gated EXIT 0 in all applicable repos. Ticket 59
closed 2026-12-11 (see below). A 20-subagent multi-provider Ember 1.1 sweep
(Muse/Cursor/OpenCode routes) re-verified the owner-gated leftovers and the
runtime probes; refinements are noted inline.

Fork worktrees were dirty on 2026-12-14 (MAIN ahead of origin with
uncommitted admin/api edits; both forks carry dozens of modified files).
Treat fork gate evidence as describing dirty trees, not committable
HEADs, until each fork owner commits or reverts deliberately. Nested
fork checkouts are gitignored in MAIN so `git add .` cannot absorb them.

## Hard constraints (do not violate)

- **Commits/PRs need explicit authorization per wave.** The backlog was
  authorized and merged 2026-12-11 (PUBLIC #60 `5c91951`, #61 `54d8756`;
  SAAS #189 `58581e3`; MAIN local-only on `codex/audit-waves-15-59` —
  origin repo `NanFengCheong/edgecms` does not exist on GitHub, do not
  push/PR MAIN until the remote is corrected). The coverage-floor wave
  below merged 2026-12-11 (PUBLIC #62 `bbae409`, SAAS #190 `1ee32e9`);
  the `edgecms-bun-testing` skill stays a local ignored file in MAIN
  (`.agents/` is gitignored there).
- Tests: `bun test --isolate <files>` always (bunfig isolate is ignored by
  bun 1.4.4; bare `bun test` leaks `mock.module` between files).
- Admin code: never import `axios` or `@/lib/api-client` (gate-enforced). Use
  `@/lib/eden-client`. Eden treaty typing is NOT end-to-end safe
  (`App = Elysia` shim) — never claim route type safety.
- `db:generate` available since 2026-12-11 reconciliation: journal guard
  exits 0 (bridge `0038_snapshot.json`; frozen `0006`/`0033` duplicate sets
  warn only — never rename those files). Still never edit the journal by
  hand to force a generate.
- Run gates sequentially per repo (`bun run check:all` at each repo root) and
  **never edit a tree while its gate runs**.
- Subagent fleet: a 20-agent multi-provider Ember 1.1 sweep ran successfully
  2026-12-11 (T01–T20; Muse provider 8, Cursor 5, OpenCode Ember-free routes 7;
  one placeholder delegate was cancelled and replaced — 20 real tasks ran).
  Delegates were read-only except the T19 follow-up, which implemented the
  migration reconciliation inline in its own thread. Credit limits may
  still bite on larger fleets.
- A transient Python process once held 48.75 GB (PID 93819); it exited on its
  own and is gone. Unrelated small Python PIDs 61661 and a sleeping cf-builds
  shell belong to other work — do not kill them.

## Completed tickets (all gated)

- **15–49:** waves of P0–P3 fixes across all repos (auth/tenant binding, JWT,
  CSRF, RAG provenance/fallback, scheduler intents, sync scoping, GraphQL
  session-bound cache, webhook SSRF/claim/jitter, billing fail-closed,
  frontend bundle splits, sync-store hardening).
- **t50–t52 (MAIN):** P2 batches + P3 batch (scheduler stamps, collection-delete
  teardown, rollback refresh, RAG fallback pooling).
- **t53 (PUBLIC), t54 (SAAS):** fork P2/P3 ports (env-push CAS/validation,
  claim CAS, preview membership, DO armEpoch, sync frontend, REST RAG hooks).
- **t55:** deploy leftovers — SAAS release-gate cron assertion (both
  directions + anti-vacuous empty-set FAIL) + `cron-triggers-pin.test.ts`;
  PUBLIC publish workflow SHA-pins; Redis healthcheck auth + credentialed
  example URL; Helm external Redis via structured host/port/db + Secret
  password (credential-embedded URL fails render); non-root API containers
  (Dockerfile `USER bun`, Helm/k8s contexts, compose `cap_drop:[ALL]`);
  fork coverage CI wired (PUBLIC floors 80/72, SAAS 74/63).
- **W5-08 publishing triage:** scheduler self-fetch skip for scheduler actors
  (all repos), sweeper epoch-millis compare (all repos), webhook jitter
  before Retry-After floor + regression test (MAIN), scheduled status
  requires `publishAt` (MAIN), same-status unpublish CAS
  `status:'published'` (all repos; fork test expectations updated), bulk
  update whitelisted to `{status,data}` (all repos).
- **t56:** PUBLIC `check:release` auto-selects library scope with WARN when no
  deploy workflows exist (forced `RELEASE_SCOPE=hosted` still NO-GOs);
  bundle defaults ratcheted 320/120 → 290/85 KB in all repos (dists
  259/263/266 KB pass); MAIN flaky alarm-horizon assertion fixed
  (`Date.now()` equality → captured window).
- **t57:** GraphQL variables size-tier threshold scaled ×6 (UTF-16-unit
  ceilings → worst-case raw JSON bytes) in all repos + 3 tier tests each.
- **t58:** dead per-request `RequestMetrics` allocation/flush removed from
  all three observability plugins; MAIN CORS cached-set accessors +
  `normalizeOrigin` bounded memo (all repos) + no-Origin early return +
  log-once. Verified already fixed: ticket-44 tracing fast path, logger
  precheck, scheduler stamped `dueMs`, header double-apply guard, metrics
  in-place LRU, analytics sink key reuse, HMAC caches bounded 128.

Post-t55 verification pass confirmed already-fixed across repos: 411
undeclared-length gate incl. DELETE; fast-path `tid`/slug-reuse guard;
create-as-published RAG indexing (PUBLIC/SAAS; MAIN rejects lifecycle
status at create); `match.snippet` fallback removed; purge-index DISTINCT
sentinel + scanned budget; SAAS billing `payment_status`/plan fail-closed;
fork partition-aware cancel (`resolveArmedScopes`); PUBLIC consumer
persist-before-ack + claim delivery; collections ORDER BY +
`findAllWithTruncation`; GraphQL `findVisibleByCollection`, truncation
metric, generation counters (PUBLIC+SAAS); metrics single-store; console
email sender refuses non-dev + never logs body; MCP null-body `-32600`;
eden-client envelope guard; SAAS AI-token quota boundary; membership-cache
rejection → 403; PUBLIC tenant-role threading; fork `optimisticVersion`
forwarding; fork claim CAS fail-closed; MAIN scheduler parallel shard puts.

## Coverage-floor wave (2026-12-11, merged)

**Root cause of CI coverage red:** CI pins Bun 1.4.2, which drops coverage
attribution for `?bypass=`-imported module copies during full-suite runs
(local 1.4.4 attributes them, which is why local runs passed while CI
failed at PUBLIC 74.5% / SAAS 70.86%). Fix in both forks: stripped
`?bypass=` import suffixes (PUBLIC 110→108 files, SAAS 126→123; the two
env-sensitive files `main.test.ts` + `plugins.controller.test.ts` keep the
suffix in each fork because module-load-time env config needs fresh
instances), relying on `--isolate` for mock isolation; added
`(await import(...)) as any` casts, fixed implicit-any params and one
unused `@ts-expect-error` per fork.

**Measured (`bun run check:coverage`, api+admin, both Bun versions):**

| Fork | Bun | API lines/fns | Admin lines/fns | Verdict |
|---|---|---|---|---|
| PUBLIC (80/72) | 1.4.4 | 87.12% / 86.97% | 84.19% / 75.76% | PASS |
| PUBLIC (80/72) | 1.4.2 | 86.74% / 88.55% | 80.06% / 73.18% | PASS (admin lines +0.06 thin) |
| SAAS (74/63) | 1.4.4 | 80.53% / 81.69% | 77.95% / 66.10% | PASS |
| SAAS (74/63) | 1.4.2 | 78.35% / 82.56% | 74.98% / 64.04% | PASS (admin thin) |

`check:all` EXIT 0 both forks (pre-existing lint warnings only); API
typechecks exit 0 both forks. CI confirmed after merge: PUBLIC #62
Coverage Gate PASS on the 1.4.2 pin (merged `bbae409`); SAAS #190 CI
success (merged `1ee32e9`). Floors were NOT lowered. Local SAAS `main`
still carries 2 pre-existing local-only commits (ahead 2, behind 54) —
left untouched for owner decision; do not reset.

**Critical tests added** (10-subagent sweep T21–T30 mapped the clusters;
implemented the critical subset — all green standalone):

- PUBLIC `jwt.test.ts` +21 its (33 pass): `parseAccessClaims` sanitization
  matrix (string `"true"`/`"1"` never elevates `sa`/`mfa`/`ev`),
  `validateRegisteredClaims` gates (exp/iat/nbf/iss/aud), transport gates
  (alg pin none/HS384/missing, weak+placeholder secret on verify, >8192
  chars, part counts, 43-char non-base64 signature catch),
  `createAccessToken` mint guards (non-finite iat, ttl ∈ (0,600],
  reserved subs, role case).
- PUBLIC `engine.test.ts` +14 its (68 pass): failed replay (stored error +
  `COMMAND_FAILED` fallback), pending → `CONCURRENT_REQUEST`, findById-throws
  still executes, role sweep (editor/superadmin/owner admit;
  member/viewer/unknown FORBIDDEN), DB role resolution + first-user
  bootstrap + fail-closed throw + `trustedInternal` bypass, transaction
  aggregate budget (>500 via `entryIds` and `ids` denied, exactly 500
  allowed), malformed sub-actor shape.
- PUBLIC `imports-purge.test.ts` (new, 12 its, real bun-sqlite drizzle):
  `purgeExpiredSources` file R2 delete+stamp, text clear, retention
  window, already-purged, delete-failure audit, missing MEDIA binding,
  attempt increment, tenant scope incl. `tenantId:''`, limit/`remaining`,
  wedged census, retry-window reopen, inconclusive no-select read.
- SAAS `image-dimensions.test.ts` (new, 17 its): PNG/GIF/JPEG (SOF
  variants, APP skip, FF00 stuffing, SOS/EOI stop, corrupt lengths) /
  WebP (VP8 14-bit mask, VP8L packing, VP8X 24-bit), short/unknown inputs.
- SAAS `sso.controller.test.ts` (new, 11 its): ACS disabled 404, metadata
  404/200, 415 content-type, missing `SAMLResponse` 400, NameID-less 400,
  no-verifier 503 fail-closed, verifier reject 401, verified role mapping
  via `SSO_ROLE_MAP`, JSON transport, `SAML_ALLOW_UNSIGNED` lab path.
- SAAS `billing.service.test.ts` +3 its: `invoice.payment_failed` grace
  (subscription `past_due`, tenant stays `active`), unknown subscription
  no-op, recovery via `payment_succeeded`.
- SAAS `plan-limits.test.ts` +6 its: DB-undefined fail-closed, `commands`
  and tenant-less permissive without DB, factory provider form, canceled
  paid-through retained, lapsed-period → free, trialing retained.

**Mapped but deferred** (floors pass without them): PUBLIC entry-handlers
bulk batch leg, assets `semanticSearch`/`searchByTerm`, tenants
deprovision/validators; SAAS demo-routes (683 uncovered lines),
releases.controller HTTP layer, entry bulk batch leg, media
`replaceInPlace`/`semanticSearch`. MAIN untouched this wave.

## Ticket 59 (RESOLVED 2026-12-11 — fork gates EXIT 0)

**Goal:** port MAIN's actorless-path anonymous pre-charge to PUBLIC+SAAS
(W5-27 P3). In MAIN, `api-security.plugin.ts` charges actorless paths
(no actor can ever resolve) in `onRequest` (`preValidationCharged` WeakMap)
so 422/415 validation rejections — which fire before `onBeforeHandle` —
are not free to flood, plus charges the anonymous bucket on JWT failure
before the 401. Forks only had the credentialed pre-charge
(`preChargedAnonymous`, W4-01 port).

**Applied (uncommitted):**

- PUBLIC `apps/api/src/auth/api-security.plugin.ts`:
  - `preValidationCharged` WeakMap after `preChargedAnonymous` (~line 232).
  - `onRequest`: `const actorlessPath = !shouldResolveActorSession(pathname, request.method)`;
    condition `(actorlessPath || authorization || cookie)`; mark branch
    `if (actorlessPath) preValidationCharged.set(...) else preChargedAnonymous.set(...)`.
  - JWT-failure site (`jwtStep`): charge anon bucket (default policy,
    identical `getRateLimitKey`) unless `preChargedAnonymous`; 429 via
    `rejectRequest(ctx.set, rateLimitFailure({scope:'caller',...}))`.
  - `checkRateLimits` call: `skipCaller: preValidationCharged.has(ctx.request) || (!identity.actorId && preChargedAnonymous.has(ctx.request))`.
- SAAS same plugin, adapted to its inline style: WeakMap after
  `preChargedAnonymous`; same onRequest change; JWT branch inline 429
  (`ctx.set.status=429`, `setRateLimitHeaders`, `createErrorEnvelope('RATE_LIMITED',...)`);
  `alreadyPreCharged` extended with `preValidationCharged.has(...)`.
- Tests (both forks): `apps/api/src/auth/api-security.prevalidation.test.ts`
  gained `DEFAULT_LIMIT = 120`, an actorless `.post('/api/sync/echo', ...)`
  schema'd route, `floodEcho` helper, and describe
  `'actorless flood pre-charge (W5-27 P3, MAIN parity)'` (422-flood → 429 at
  limit; valid-body no-double-charge lands 429 exactly at limit).
  Standalone: **4 pass / 0 fail in each fork**; fork API typechecks pass;
  auth suites (prevalidation, rate-limit.middleware, declared-size-ceiling,
  authorization) pass standalone.
- MAIN untouched by t59 (no MAIN re-gate needed).

**RESOLVED 2026-12-11 (gates EXIT 0 both forks; logs overwritten at
`/tmp/t59-public-gate.log`, `/tmp/t59-saas-gate.log`).** The HS-07 failures
reproduced standalone deterministically (T10/T11: PUBLIC 1 fail, SAAS 3 fail;
same assertions as the gate — not gate-order artifacts). Fix implemented as
Option C, extended to every pre-charge site sharing the skip invariant:
PUBLIC `resolveRateLimitPolicy(tenantSlug, category, resolveTenantRateLimit)`
in `onRequest` and in the `jwtStep` anon charge; SAAS the inline equivalent
(`tenantSlug && resolveTenantRateLimit ? await resolve... : DEFAULT`) in
both sites, plus `upgradeUrl` spread into both SAAS 429 envelopes
(onRequest + jwtStep) so the typed-429 body carries the host `upgradeUrl`.
New regression describe in both forks' `api-security.prevalidation.test.ts`:
`actorless tenant pre-charge uses host policy (T59 Option C)` — 422-flood
against host limit 2, valid-request no-double-charge, exhausted caller does
not drain the tenant pool (5/5 exact). Standalone: PUBLIC 12 pass, SAAS 14
pass; API typechecks exit 0; `check:all` EXIT 0 PUBLIC then SAAS (0 `(fail)`
lines in either log; lint warnings only).

**Root cause (confirmed by T01/T02/T05/T06):** forks resolve a **host policy per
tenant** in `onBeforeHandle` (`resolveRateLimitPolicy(tenantSlug, category,
resolveTenantRateLimit)` inside `checkRateLimits`), which can set a small
caller `limit`. The new onRequest actorless charge uses the **default**
policy (limit 120) and marks `preValidationCharged`, so `checkRateLimits`
skips the caller consume entirely (`skipCaller` / `alreadyPreCharged`) —
the host caller limit is never applied, and the tenant bucket condition
(`rate?.allowed !== false`, true when `rate` is undefined) lets tenant
tokens drain even when the host caller budget should have cut the request
off first. MAIN has no tenant bucket and its category policy is the same
in both phases, so MAIN parity does not expose this.

**Fix options (pick with evidence from tenant-rate-limits.test.ts):**

- **C (recommended):** in `onRequest`, when `actorlessPath && tenantSlug`,
  resolve the same policy `checkRateLimits` would
  (`resolveRateLimitPolicy(tenantSlug, category, resolveTenantRateLimit)`)
  for the pre-charge; keep marks/skips. Caller exhaustion then 429s in
  `onRequest` before any tenant consume; tenant bucket semantics preserved.
  `onRequest` is async; the resolver is the plugin option already destructured.
- **B:** only skip the caller consume when no tenant budget applies
  (no tenantSlug / no resolver) — but then actorless tenant paths
  double-charge the same key (default + host), halving effective limits.
- **D:** pre-charge actorless only without tenantSlug; tenant-namespaced
  actorless 422 floods stay uncharged (partial fix, weaker than C).

Read first: PUBLIC `checkRateLimits` + `resolveRateLimitPolicy` +
`pickRateLimitDenial` (api-security.plugin.ts), `consumeRateLimitDistributed`
L1/KV behavior (auth/rate-limit.middleware.ts), the three HS-07 tests, then
SAAS equivalents (SAAS limiter is inline in onBeforeHandle with L1 peek;
tenant bucket gated on `rate.allowed`).

**Follow-ups from the sweep (not in t59 scope, decide before any port):**
(a) `tenantLimit` bucket is still not charged for actorless requests rejected
before `onBeforeHandle` (411/413/415/422) — caller bucket is their only
ceiling; rotating IPs can flood tenant validation paths up to the caller
limit per IP. Charging tenant-total in `onRequest` needs a second skip
marker. (b) SAAS-only: `x-edgecms-admin-token`-only floods are free — the
pre-charge predicate requires `authorization`/`cookie`/actorless, and the
admin-token branch 401s before the jwtStep charge (T08). (c) SAAS synthetic
success headers report full `remaining` for pre-charged requests (T08).
(d) Double resolution per request (onRequest + onBeforeHandle) is a Map hit
with the cached wrapper; a raw uncached resolver doubles host-callback cost
and a 30s TTL boundary could split policies mid-request (T02).

## Owner-gated leftovers (need user input/external state — do not improvise)

1. `.dockerignore` files are tracked in both forks (verified 2026-12-14).
   PUBLIC is hardened. SAAS gained `**/*.crt` and `.npmrc` exclusions
   on 2026-12-14 (uncommitted). No commit authorization is outstanding
   for the PUBLIC file.
2. Image digests: `minio/minio:latest`, `minio/mc:latest`,
   `ghcr.io/skyvis-my/edgecms-api:oss` still mutable (PUBLIC+SAAS). Registry
   unreachable from this environment; digests cannot be resolved/verified.
3. ~~Migration snapshot reconciliation~~ RESOLVED 2026-12-11: bridge
   `0038_snapshot.json` installed (TS-derived, cross-checked vs all-43-migrations
   local DB + live staging/production dumps), duplicate `0006`/`0033` sets frozen
   allowlisted in the guard. Residuals: live envs record migrations only through
   0031 (0032–0038 pending next deploy); live-only auth objects/drift not in MAIN
   schema/migrations tracked in guard header item 2.
4. Scheduler wrangler tomls in both forks are committed with `LOCAL_*`
   placeholder IDs (annotated NOT DEPLOYABLE, byte-identical across
   forks). Real per-env values are still owner-supplied before any
   scheduler deploy.
5. `grv` global-role fence: MAIN mints/checks `grv` but has no bumper or
   caller; forks use `mfa` instead. Finish-it-or-drop-it product decision.
6. Accepted residuals (assessed, left by design): DNS-rebinding TOCTOU on
   webhook hosts; fresh-token 60s revocation skip; session cookie-cache
   global-role staleness ≤300s; late-notify fence race in scheduler;
   REST create-as-published contract (SAAS owner decision); null
   `searchFields` default-deny is implemented (product owns the policy);
   per-tenant AI daily budget needs pricing decision (W5-09 P2).

**2026-12-11 sweep refinements (T12–T20, read-only evidence):**

- `.dockerignore` (T12, corrected 2026-12-14): both files are tracked.
  PUBLIC (hardened) excludes `**/*.crt`, `.npmrc`, `**/.npmrc`, logs,
  keys, `.dev.vars`, and env files. SAAS lacked the cert/npmrc lines
  until 2026-12-14, when they were added to match PUBLIC (uncommitted).
  Bake risk remains real for dirty-tree builds (`COPY . .` stages
  untracked secret files) even with hardened ignores; build only from
  clean trees for release images.
- Image digests (T13): 6 runtime mutable refs per fork (minio/minio:latest ×3,
  minio/mc:latest, ghcr api:oss ×2 via values/templates). No in-repo evidence
  of a registry blocker — postgres/redis/bun/nginx are already `@sha256:`-
  pinned in the dirty `deploy/` diff; nobody recorded why minio/mc/api stayed
  mutable, and no workflow publishes `edgecms-api:oss`. Pinning still needs a
  live registry lookup + owner version choice for MinIO; nothing gates
  reintroducing `:latest` today.
- Scheduler IDs (T14): both forks' `wrangler.scheduler.toml` are byte-identical,
  `LOCAL_ACCOUNT_ID`/`LOCAL_DATABASE_ID`/`LOCAL_KV_NAMESPACE_ID` top-level
  only, NOT DEPLOYABLE annotation is itself uncommitted. MAIN has no scheduler
  file. PUBLIC main wrangler also carries top-level `LOCAL_*` (+ STAGING_*/
  PRODUCTION_* placeholders); SAAS main wrangler has real IDs.
- `grv` (T18): dead-but-armed in MAIN — minted/stamped and checked, zero prod
  bump callers, no in-app global-role writer exists; forks have no `grv`
  (`mfa` is a different 2FA claim, not a fence). Finish-it = build the
  global-role write route + bump; drop-it = remove claim/check/tests (file
  list in T18). Owner product decision stands.
- Migration journal (T19): 43 journal entries / 43 SQL files, no drift;
  snapshot covers only prefix 0025 (16 entries / 13 prefixes missing);
  guard ALSO hard-fails duplicate prefixes `0006` (×2) and `0033` (×4) —
  snapshot regen alone will NOT unblock `db:generate`. Backfill SQL itself
  is filename-applied and NOT blocked; only drizzle-kit loop closure is.
  **Resolved 2026-12-11:** `0038_snapshot.json` bridge installed + both
  duplicate sets frozen allowlisted (warnings); guard exits 0 and
  `db:generate` is a no-op. Live check found staging+production
  `d1_migrations` stop at 0031 (HANDOFF's "0032–0038 applied" was wrong) and
  both DBs carry non-MAIN objects (auth columns/tables; staging also carries
  a whole second lineage) — catalogued in guard header item 2, not encoded
  into the snapshot.
- Accepted residuals (T15): both still present by design in all repos —
  DNS-rebinding TOCTOU (lexical validation only, raw `fetch`, no pinning;
  `redirect:'manual'` only) and fresh-token revocation skip
  (`AUTH_REVISION_CHECK_AFTER_SECONDS = 60`, KV block skipped while fresh).
- Query plans (T16): local D1 exists but empty/unmigrated — probe blocked
  until `db:migrate:local` (+ optional smoke seed). Predicted: tenant-wide
  `findAll` = collections index seek + entries index seek + TEMP B-TREE sort
  (`entries.tenant_id` index unusable — predicate is on `collections`);
  dashboard EXISTS = full `SCAN entries` + per-row PK probe; asset
  `searchByTerm` = tenant/deleted index seek + TEMP B-TREE CASE sort.
- Encoded paths (T17): fail-closed statically — WHATWG collapses `%2e%2e`
  before both layers; `%2F` never becomes a separator (router 404s);
  `%61cme` over-denies (403), never bypasses. Proposed 8-case integration
  test file `apps/api/src/tests/auth/encoded-path.test.ts` not yet written.
- Vectorize (T20): code filters on `kind` + `tenantId` (SAAS also
  `releaseId`/`requestedLocale`) but NO repo codifies metadata indexes —
  runbook creates the index without them; provisioning presumed external.
  Verify per env: `wrangler vectorize list-metadata-index <index> --json`.

## Runtime-probe residue (optional, testable locally)

- Seeded-D1 `EXPLAIN QUERY PLAN` evidence for query-plan claims (tenant-wide
  `findAll` JOIN vs `tenant_id` index, dashboard EXISTS scans, asset
  `searchByTerm` CASE sort). Plans so far are inferred from indexes.
- Encoded-path (`%2F`, `%2e%2e`) plugin-vs-router divergence integration
  test — static review says fail-closed; no live probe yet.
- Live Vectorize metadata-index provisioning (`kind`/`tenantId` indexed
  fields) cannot be verified from repo; needs deployed-env check.

## Session mechanics

- Goal id `goal-01a260d0-b18d-7902-a08e-89bf6c461d84`, 98%. Report progress
  with `muse.report_progress` after meaningful work; blocked only after 3
  consecutive no-progress goal turns (count resets on any progress turn —
  t56, t57, t58 each reset it; current turn made progress via diagnosis).
- Gate logs live in `/tmp/t5x-*-gate.log`; background gate commands deliver
  results automatically — never poll them; snooze with `report_progress`
  if only waiting.
- Final turn reports should be concise: what changed, gate evidence with
  file links, owner-gated blockers. No commits without explicit user ask.
