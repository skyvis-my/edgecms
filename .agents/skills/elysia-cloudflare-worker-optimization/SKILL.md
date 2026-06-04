---
name: elysia-cloudflare-worker-optimization
description: Optimize an existing ElysiaJS API running on Cloudflare Workers for very low framework/request overhead, especially EdgeCMS-style Bun workspace apps using Elysia, Eden contracts, Drizzle D1, KV/R2/Queues, and Wrangler. Use when asked to reduce Worker CPU time, target around 1ms route overhead, decide whether to keep Elysia vs Hono/native fetch, add route-level fast paths, profile Elysia middleware/controller overhead, or apply Cloudflare Worker hot-path optimizations without a full framework rewrite.
---

# Elysia Cloudflare Worker Optimization

Goal: keep current Elysia surface unless measurement proves a narrow fast path is worth it. Target `<1ms` for framework glue on trivial/hot routes, not for full auth + D1 + JSON + tenant workflows.

Use `references/research-notes.md` when current framework/runtime facts matter.

## Default Stance

Prefer this order:

1. Measure route CPU and wall time.
2. Remove avoidable request-path work inside current Elysia app.
3. Split request-critical vs admin/background/deployment work.
4. Add native `fetch` pre-routing only for ultra-hot public routes.
5. Consider Hono only as a small pre-router or for new tiny Workers.
6. Avoid full Hono rewrite unless Elysia overhead is measured as dominant and contract migration cost is accepted.

## Target Definition

Define target before editing:

```text
Goal: [route/user-visible invariant]
Allowed areas: [exact files/modules]
Do not touch: [contracts/admin/client/migrations/etc.]
Budget: trivial fast path <=1ms CPU overhead p50/p95; real auth/D1 route measured and improved from baseline
Correctness guards: auth, tenant, role, schema validation, audit, content state, cache key scope
Verification: [focused tests + wrangler/local smoke + CPU evidence]
```

Treat `<1ms` as a fast-path overhead target. If route needs auth, body parsing, D1, KV, R2, Vectorize, or JSON serialization, report full CPU separately.

## CPU and Memory Minimum

Default to the smallest request path:

- Parse `new URL(request.url)` once per request, then pass `pathname` through guards.
- Precompute deployment config at isolate startup: allowed origins, header strings, static sets, route predicates, and other env-derived constants.
- Do not allocate per request for health/static/cache paths: avoid new arrays, regexes, sets, service objects, session objects, and debug payloads unless the route needs them.
- Gate JWT parse, session lookup, tenant lookup, CSRF, and rate-limit work by route/method before any binding calls.
- Return from KV snapshot hits before D1 lookup, TTL computation, schema expansion, or snapshot regeneration. Keep tenant/version/cache-key dimensions explicit.
- Use native `fetch` only for tiny liveness/static paths such as `/api/health/live`; keep readiness and dependency checks on the Elysia route.
- Defer non-response-critical side effects with `ctx.waitUntil`: Vectorize indexing, webhook fanout, analytics, cache warming, notification dispatch, and audit enrichment that does not affect response correctness.
- Batch queue sends with `sendBatch`, and consume batches with bounded concurrency plus per-message `ack()`/`retry()`.
- Avoid retaining large request bodies, R2 objects, embedding payloads, or result lists after response data is built.
- Keep benchmark artifacts small: log JSON summaries, not per-sample traces.

## Measurement First

Capture baseline per route before optimizing:

- Use Cloudflare Workers Logs, Tail Workers, or Logpush for `cpuTime` and wall time when deployed.
- Use Wrangler/local smoke only as comparative signal; do not claim production CPU from local `performance.now()`.
- Add temporary route timing only when logs are unavailable, then remove it unless observability is explicitly requested.
- Separate cold-start/startup, route match, auth/session, tenant lookup, body parse, validation, controller, D1/KV/R2, serialization, and response construction.

Minimum evidence:

```text
route, method, sample size, p50/p95 CPU, p50/p95 wall, binding calls, payload size, auth mode, cache state
```

## Elysia Hot-Path Checks

Inspect these before larger changes:

- Ensure Cloudflare adapter is used and app is compiled for Workers.
- Do not disable AOT unless a measured Worker issue requires it.
- Avoid global middleware work that every request pays for.
- Scope auth, tenant lookup, validation, OpenAPI/doc plugins, and parsing to route groups that need them.
- Avoid deriving expensive data in `.derive`, `.resolve`, hooks, or decorators for routes that do not use it.
- Avoid repeated URL parsing and repeated request body reads.
- Return simple `Response` objects for hot static/health/cache routes when type contract is not needed.
- Keep OpenAPI/schema generation out of per-request code.

## Native Fast Path Pattern

Use native pre-routing only when all are true:

- Route is public or has a simple auth/cache rule that can be proven safe.
- Response shape is stable and does not need Eden/admin contract inference.
- Elysia overhead is measured as material.
- Cache/tenant/locale/permission dimensions are explicit.
- Fallback to Elysia remains unchanged for all other routes.

Sketch:

```ts
const elysia = app.compile()

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return new Response('ok', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }

    return elysia.fetch(request, env, ctx)
  },
}
```

Do not fast-path tenant/private/draft/admin responses unless cache/auth proof is concrete.

## Worker Optimization Rules

Apply Cloudflare platform primitives before code-heavy fixes:

- Static assets, redirects, static headers, route exclusions, and caching rules should run outside Worker when possible.
- Use `ctx.waitUntil(...)` for analytics, webhooks, audit fanout, cache warming, notifications, and background work that user does not need synchronously.
- Batch independent D1/KV reads only when correctness allows.
- Short-circuit cache hits before relational reads when invalidation/version keying is already proven safe.
- Remove N+1 D1 queries in list/detail endpoints before changing framework.
- Stream or redirect R2 media; do not load whole objects for metadata-only paths.
- Keep Vectorize/AI/embedding calls out of mutation response paths unless user must see result.
- Use bounded concurrency; never unbounded `Promise.all` over user-controlled arrays or queue batches.

Never optimize by weakening auth, tenant isolation, role checks, validation, signatures, audit logs, publishing state, or schema correctness.

## EdgeCMS Workflow

For `/Users/nanfengcheong/Projects/edgecms`:

1. Read `docs/Cloudflare_Worker_Optimization_Playbook.md`.
2. If changing Worker request handling, bindings, cache, or background jobs, run the skepticism gate from `docs/Agentic_Skepticism_Playbook.md`.
3. For risky fixes, save hypotheses in `docs/adversarial-hypotheses/<surface>-<YYYY-MM-DD>.md` and turn the highest-value hypothesis into one public-behavior test.
4. Keep changes scoped to `apps/api` unless admin contract behavior must change.
5. Preserve Eden/admin contract assumptions unless user explicitly accepts API/client migration.

Useful checks, pick narrowest relevant set:

```shell
bun run --filter edgecms-api typecheck
bun run --filter edgecms-api test
bun run typecheck
bun run test
bun run build
bun run check:all
```

Use local Wrangler/API smoke for changed routes when runtime behavior matters.

## Report Format

End with:

```markdown
## Summary
- Baseline:
- Change:
- Measured effect:
- Correctness guard:
- Verification:
- Residual risk:
- Follow-up:
```

If no code changed, state recommended next experiment and exact route(s) to measure first.
