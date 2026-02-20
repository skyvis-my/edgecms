# Research: ElysiaJS + TypeScript Backend API Best Practices

**Date:** 2026-02-19  
**Backend:** inline (no spawn backend available in this runtime)  
**Scope:** Official guidance for ElysiaJS, TypeScript, Cloudflare Workers, and OWASP API security; aligned to EdgeCMS API conventions.

## Summary

Elysia’s official guidance emphasizes explicit composition (`.use`), schema-based validation, and careful state/decorator usage for type-safe APIs. TypeScript guidance confirms strict compiler settings as the baseline for backend correctness, while Cloudflare guidance stresses non-blocking background work (`waitUntil`) and runtime/secret constraints. OWASP guidance reinforces HTTPS-only transport, object-level authorization, and strict HTTP semantics.

## Key Files

| File | Purpose |
|------|---------|
| `apps/api/src/app.ts` | Main Elysia app composition, middleware chain, OpenAPI integration, route mounting |
| `apps/api/src/auth/auth.middleware.ts` | Auth plugin + macro-based auth context behavior |
| `apps/api/src/tenants/tenant.middleware.ts` | Tenant-scoped request context derivation |
| `apps/api/src/*/*.controller.ts` | Route/transport layer in feature slices |
| `apps/api/src/*/*.service.ts` | Business logic layer |
| `apps/api/src/*/*.repository.ts` | Data access layer |
| `docs/elysia-typescript-backend-api-best-practices.md` | New implementation-facing guidance doc |

## Findings

1. **Elysia plugin-first composition is the right default.**
   - Official docs promote splitting by plugin and composing with `.use`.
   - Existing code already follows this in `apps/api/src/app.ts`.

2. **Validation should remain schema-first and explicit at route boundaries.**
   - Elysia supports typed runtime validation for `params/query/body/headers/cookie/response`.
   - Response schemas should remain explicit for contract consistency across Eden clients.

3. **OpenAPI plugin should be the canonical API docs path.**
   - `@elysiajs/openapi` is the current plugin.
   - `@elysiajs/swagger` is documented as deprecated.

4. **TypeScript strictness must stay enabled; avoid weakening trust boundaries.**
   - `strict` and `noUncheckedIndexedAccess` are confirmed best-practice tsconfig flags.
   - API boundary data should be `unknown` until narrowed/validated.

5. **Edge runtime behavior requires non-blocking asynchronous side effects.**
   - Cloudflare documents `ctx.waitUntil` for background work.
   - API request handlers should avoid heavy fanout or unbounded parallelism in the request lifecycle.

6. **Security focus should center on object-level authorization and protocol correctness.**
   - OWASP API Top 10 highlights object property/object-level authorization risks.
   - REST cheat sheet emphasizes HTTPS-only endpoints and explicit method/media-type handling.

## Gaps / Risks

- `exactOptionalPropertyTypes` is not enabled in `apps/api/tsconfig.json`; enabling it can reduce subtle optional field bugs but may require incremental migration.
- Verify all long-running non-critical side effects are consistently shifted to queue or `waitUntil` paths.

## Sources

- <https://elysiajs.com/essential/best-practice>
- <https://elysiajs.com/essential/validation>
- <https://elysiajs.com/plugins/openapi.html>
- <https://elysiajs.com/plugins/swagger.html>
- <https://www.typescriptlang.org/tsconfig/strict.html>
- <https://www.typescriptlang.org/tsconfig/noUncheckedIndexedAccess.html>
- <https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil>
- <https://developers.cloudflare.com/workers/platform/limits/>
- <https://developers.cloudflare.com/workers/configuration/secrets/>
- <https://owasp.org/API-Security/editions/2023/en/0x00-toc/>
- <https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html>
