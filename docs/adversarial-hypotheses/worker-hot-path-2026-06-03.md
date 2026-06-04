# Worker Hot Path Optimization Hypotheses

## Scope

Surface: Worker request hooks, public cache hit path, RBAC role mutation, asset vector side effects, webhook queue dispatch, and health probes.

Goal: reduce avoidable framework/request overhead while preserving auth, tenant isolation, CSRF, authorization, CORS, rate limits, and security headers.

## Hypotheses

1. Health/root API requests should not pay JWT parsing, session resolution, or distributed rate-limit KV work because they do not read private data and are used as liveness/readiness probes.
2. Public/admin API routes must keep rate limiting because removing it would weaken abuse controls on content reads and admin operations.
3. Admin and tenant-admin routes must keep app-level authorization before controller execution because tenant middleware is not an authorization gate.
4. CORS/HSTS env parsing should be isolate-startup work, not repeated request work, because values are deployment configuration.
5. Tenant custom-role lookup, update, and delete must scope by tenant ID, not only role ID, because Worker-level authz checks can otherwise protect the wrong tenant mutation target.
6. Public cache hits should return from KV snapshots after tenant-scoped version key resolution, without D1 collection lookup or TTL computation, because cache-hit latency should not depend on database work.
7. Asset upload/update/delete responses should not wait for Vectorize indexing when metadata persistence already succeeded; vector search can be eventually consistent if errors are logged and scheduled with `ctx.waitUntil`.
8. Webhook enqueue work should batch queue sends and consume messages with bounded concurrency while preserving per-message `ack()`/`retry()` behavior.
9. Native liveness health can bypass Elysia only for `/api/health/live`; readiness `/api/health` must keep existing dependency checks.

## Test Target

Use the existing public-behavior benchmark contract:

```shell
bun test apps/api/src/tests/benchmarks/api-hot-paths.bench.test.ts
```

Success condition: all included full-app route cases remain under the 1ms median budget and app contract responses keep expected statuses.
