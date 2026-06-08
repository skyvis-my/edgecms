# EdgeCMS Subagents Self-Learning Memory

This file stores durable lessons that critics and implementation agents must consult before high-stakes EdgeCMS work. Add only concrete, reusable, evidence-backed lessons. Do not add vague preferences or speculative future features.

## Current Seed Lessons

### Typed Admin API Access

* **Incident / Risk**: Direct, untyped HTTP clients in the admin app can drift from Elysia route contracts and bypass shared request/response handling.
* **Lesson Learned**: Admin code must use the typed API client in `apps/admin/src/lib/api-client` and avoid direct `axios` usage.

### Background Work In Workers

* **Incident / Risk**: Non-critical side effects that block Cloudflare Worker responses can raise latency and make webhook, analytics, or fanout failures user-visible.
* **Lesson Learned**: Use `ctx.waitUntil(...)` for non-critical background work where the request can safely return before the side effect completes.

### AI Command Safety

* **Incident / Risk**: AI-generated content commands can mutate CMS state differently from the preview if dry-run and execution paths diverge.
* **Lesson Learned**: Keep AI command envelopes schema-validated, previewable, and confirmed before execution. Tests should cover both preview and execution behavior for risky workflows.

### Publishing State Clarity

* **Incident / Risk**: Ambiguous draft/live/version labels can cause operators to publish, overwrite, or roll back content unintentionally.
* **Lesson Learned**: Admin UI and API responses must distinguish draft, published, scheduled, archived, and version history states with concrete labels and safe destructive-action confirmation.

### Migration/Data Safety

* **Incident / Risk**: D1/SQLite migrations can cause irreversible content or auth data loss if schema changes are generated without checking existing data and rollback impact.
* **Lesson Learned**: For migration work, inspect schema impact, run the narrowest available migration/test command, and document rollback or residual risk before completion.

### Edge Cost Hot Paths

* **Incident / Risk**: Repeated KV/R2/D1/Vectorize reads or sequential queue processing in hot paths can inflate latency and Cloudflare cost.
* **Lesson Learned**: Cache where correctness allows, batch or parallelize independent async work, and keep request-critical Worker paths small.

### Platform-First Worker Optimization

* **Incident / Risk**: Solving static redirects, headers, and asset routing in Worker code adds isolate startup, CPU time, and failure surface where Cloudflare platform config can do the work.
* **Lesson Learned**: Prefer Cloudflare platform primitives for static routing, headers, redirects, and asset serving before adding Worker JavaScript to request-critical paths.

### Request-Critical Background Work

* **Incident / Risk**: Awaiting audit, webhook, cache warming, telemetry, or notification fanout inside a user-facing request can turn non-critical outages into admin/API latency and failures.
* **Lesson Learned**: Keep response-critical work minimal. Move non-critical side effects to `ctx.waitUntil(...)`, Queues, or Durable Objects when correctness allows.

### Cache Integrity Before Cache Speed

* **Incident / Risk**: Edge caches can accidentally reuse data across tenants, auth scopes, locales, content states, or signed asset permissions if cache keys omit security-relevant dimensions.
* **Lesson Learned**: Include tenant, auth scope, content state, locale, and permission dimensions in cache keys where relevant. Never trade tenant isolation or signature validation for cache hit rate.

### Competitive Improvement Claim Hygiene

* **Incident / Risk**: Competitor-parity work can copy SonicJS or Strapi claims into EdgeCMS docs before local behavior, package artifacts, or deployed proof exist.
* **Lesson Learned**: Competitive loops must separate competitor facts, EdgeCMS local proof, deployed/public proof, and explicit deferrals. Publishable, installable, marketplace, public-route, Strapi-level ecosystem, and deployed-performance claims need direct evidence before docs can state them as available.
* **Evidence**: `docs/goals/sonicjs-differentiator-loop/state.yaml`, `packages/create-app/package.json`, `docs/public/quickstart.md`.

### Remote Performance Claim Boundary

* **Incident / Risk**: Local Worker tests or docs-only checks can be mistaken for deployed cold-start or edge-latency proof.
* **Lesson Learned**: Remote performance and cold-start claims require a receipt with deployed URL, path, date/time, command, and p95 result. Local perf commands prove only local behavior.
* **Evidence**: `docs/public/quickstart.md`, `packages/schemas/src/plugin-release.ts`, `scripts/public-read-performance.test.ts`.

## Proposed Lesson Template

```markdown
### <Lesson Title>

* **Incident / Risk**: <Specific regression, incident, or failure mode.>
* **Lesson Learned**: <Actionable rule future agents can apply.>
* **Evidence**: <File, test, issue, incident note, or command proof.>
```
