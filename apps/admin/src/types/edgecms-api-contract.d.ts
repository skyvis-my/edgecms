// Shim, not the real contract. apps/admin cannot alias `edgecms-api/contract` to apps/api
// sources: admin's own `@/*` path map would hijack the ~800 `@/` imports inside the api graph
// and admin has no `@cloudflare/workers-types` for the `cloudflare:workers` specifiers those
// files use. `App = Elysia` carries no route schema, so `treaty<App>` in lib/eden-client.ts is
// intentionally untyped — every accessor is `any`. The `elysia` devDependency in
// apps/admin/package.json exists only for this type import; removing it makes the shim resolve
// to `any` silently under `skipLibCheck` rather than error, which is why fallow's
// unlisted-dependencies rule is the thing that notices.
declare module 'edgecms-api/contract' {
  import type { Elysia } from 'elysia'
  export type App = Elysia
}
