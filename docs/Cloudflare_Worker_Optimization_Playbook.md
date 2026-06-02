# Cloudflare Worker Optimization Playbook

Use this before changing Worker hot paths, Cloudflare bindings, cache behavior, background jobs, or edge-facing API routes.

## Optimization Order

1. Preserve correctness, tenant isolation, auth, validation, signatures, audit logs, and data integrity.
2. Identify whether code is request-critical, background-only, admin-only, or deployment-only.
3. Remove unnecessary Worker work with Cloudflare platform primitives where possible.
4. Reduce remote binding calls in hot paths.
5. Cache only after cache key safety is proven.
6. Move non-critical work out of the response path.
7. Verify with narrow tests plus build/typecheck or local Worker smoke when relevant.

Never optimize by weakening security, tenant isolation, schema validation, AI command confirmation, auditability, or publishing state correctness.

## Request Path Checklist

For request-critical Worker/API code:

* Parse request URL once and pass the parsed value through helpers.
* Validate method, route, auth, tenant, and body size before expensive work.
* Reject oversized bodies based on actual received bytes, not only `content-length`.
* Avoid repeated JSON parse/stringify in hot paths.
* Avoid sequential independent awaits; use bounded parallelism where correctness allows.
* Use `ctx.waitUntil(...)` for non-critical side effects.
* Keep AI generation, webhooks, analytics, cache warming, and notification fanout outside critical response paths unless the user must see the result synchronously.
* Use explicit cache keys that include tenant, auth scope, locale, content state, and permission dimensions where relevant.
* Do not cache private, draft, preview, or role-scoped responses unless the key and invalidation model are explicit.

## Cloudflare Binding Guidance

### D1

* Prefer narrow indexed queries.
* Avoid N+1 queries in admin list/detail screens.
* Keep write transactions short.
* Treat migrations as data-risk changes, not performance-only changes.
* Verify schema drift with Drizzle commands when migrations change.

### KV

* Use KV for eventually consistent config/cache data, not strict transactional state.
* Batch independent reads when possible.
* Cache hot public config only with tenant-safe keys and clear invalidation.
* Do not trust KV content that should be signed or scoped without re-validating integrity.

### R2

* Stream large media where possible.
* Avoid loading whole objects into memory for metadata-only work.
* Keep object keys tenant-scoped and collision-resistant.
* Be explicit about public vs private asset URL generation.

### Queues

* Use Queues for webhook fanout, audit fanout, media processing, and slow integrations.
* Process independent messages concurrently with bounded limits.
* Make handlers idempotent because retries are normal.
* Capture poison-message evidence before dropping or dead-lettering.

### Durable Objects

* Use Durable Objects for coordination, locks, scheduling, or stateful sequencing.
* Keep object methods small and avoid turning one object into a global bottleneck.
* Document consistency assumptions when replacing D1/KV logic with Durable Objects.

### Vectorize

* Keep embedding/search calls out of critical mutation paths unless required.
* Cache stable semantic-search results only when auth and tenant scope are part of the key.
* Bound result counts and payload sizes.

## Platform-First Wins

Prefer platform config over Worker code for:

* Static redirects
* Static headers
* Static asset serving
* Route exclusions
* Simple caching rules
* Bot/rate-limit controls available in Cloudflare settings

The fastest Worker code is code that does not run.

## Optimization Critic Report Addendum

When `edge_perf_critic` reviews Worker optimization, add:

```markdown
## Worker Optimization
- Request-critical path:
- Binding calls before/after:
- Cache key dimensions:
- Background work moved:
- Correctness guard:
- Cost/latency risk remaining:
```

## Useful Verification

Pick the narrowest checks that match the change:

```shell
bun run typecheck
bun run test
bun run build
bun run --filter edgecms-api db:generate
bun run --filter edgecms-api db:migrate:local
```

For runtime behavior, prefer local Wrangler/API smoke against the exact route changed. Report any check that cannot run and the residual risk.
