# Research Notes

Last checked: 2026-06-03.

## Primary facts

- Elysia supports Cloudflare Workers through an experimental Cloudflare Worker adapter. Worker apps must use the adapter and call `.compile()` before export.
- Elysia Cloudflare docs require Wrangler and a `compatibility_date` of at least `2025-06-01`.
- Elysia Cloudflare docs say AOT can be used on Workers as of Elysia `1.4.7`; `aot: false` is no longer required and AOT is recommended for performance and plugin encapsulation.
- Elysia Cloudflare limitations include no `Elysia.file` / Static Plugin because Workers lack `fs`; use Workers Assets/static asset config instead.
- Bun docs describe Elysia as Bun-first and performance-focused, taking advantage of Bun HTTP, file system, and hot reload APIs.
- Cloudflare Workers CPU time excludes waiting on network requests, KV reads, or database queries. Cloudflare docs state average Worker CPU is about `2.2ms`; auth, SSR, or large payload parsing often uses `10-20ms`.
- Cloudflare docs recommend Workers Logs, Tail Workers / Logpush, and DevTools CPU profiling for CPU usage monitoring.
- Cloudflare Hono guide frames Hono as a Worker app framework and notes SPA asset routes can avoid Worker invocation with `assets.not_found_handling = "single-page-application"`.

## Implications

- Elysia benchmark claims are not enough for Worker decisions because much Elysia positioning is Bun-runtime centered.
- Hono is Cloudflare-native enough to consider for new tiny Workers or pre-routing, but EdgeCMS full rewrite cost is high because existing Elysia controllers, middleware, OpenAPI behavior, Cloudflare adapter, and Eden/admin assumptions all move.
- `<1ms` is realistic only for trivial route overhead or public cached/native fast paths. It is not a realistic blanket target for routes doing auth, tenant lookup, D1, JSON parsing, schema validation, or serialization.
- Best EdgeCMS path: keep Elysia, profile per route, reduce global middleware and binding calls, move non-critical work to `ctx.waitUntil`, and add native/Hono pre-routing only for ultra-hot public routes.

## Source URLs

- Elysia Cloudflare Worker integration: https://elysiajs.com/integrations/cloudflare-worker
- Bun guide for Elysia: https://bun.sh/docs/guides/ecosystem/elysia
- Cloudflare Workers limits / CPU time: https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare Hono guide: https://developers.cloudflare.com/workers/framework-guides/web-apps/more-web-frameworks/hono/
- Hono docs: https://hono.dev/docs/
