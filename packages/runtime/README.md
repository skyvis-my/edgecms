# @edgecms/runtime

Private internal package providing the EdgeCMS runtime as a consumable artifact for external Worker consumers.

> **Not yet published.** `packages/runtime` is listed in `scripts/publish-packages.ts` and
> `scripts/check-package.mjs` fails the package if `private: true` is set, so it is
> publishable by design — but the declaration defect under "How the `edgecms-api/*`
> re-exports are resolved" must be fixed first. Until then it is only safe as a local
> tarball, and consumers inside the monorepo rely on the `tsconfig.json` `paths` map.

## What this package provides

- `createApp(options?)` — Elysia application factory that serves all EdgeCMS routes
- `bootstrapApp(options?)` — Worker lifecycle bootstrap (env validation, plugin loading, metric config)
- `type App` — full Eden Treaty route type contract for typed admin API clients
- `type Env` — Cloudflare Worker environment bindings type
- `type CreateAppOptions`, `type BootstrapOptions` — composition option types
- Plugin isolation: `createPluginRuntime`, `createPluginRegistry`
- Metrics isolation: `createMetricsRegistry`, `type MetricSink`

## Usage in a Cloudflare Worker

```ts
import { createApp, bootstrapApp } from '@edgecms/runtime'
import type { App, Env } from '@edgecms/runtime'

const app = createApp()

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    await bootstrapApp({ env })
    return app.fetch(request, env, ctx)
  }
}
```

## Eden Treaty client (admin)

```ts
import { treaty } from '@elysia/eden'
import type { App } from '@edgecms/runtime'

const eden = treaty<App>('http://localhost:8787')
const { data } = await eden.api.health.get()
```

## Build

```bash
bun run --filter @edgecms/runtime build
```

## How the `edgecms-api/*` re-exports are resolved

`src/index.ts` re-exports every symbol from `edgecms-api/*` subpaths. `edgecms-api` is the
private `apps/api` workspace, and this package declares **no** dependency on it. That is
intentional and it is only half-safe:

- **JavaScript is self-contained.** `scripts/build.mjs` does not bundle `src/index.ts`; it
  bundles `apps/api/src/app.ts` and writes `dist/index.js` as `export * from './app.js'`.
  The `external` list is `cloudflare:workers`, `cloudflare:sockets`, `node:*` and
  `__STATIC_CONTENT_MANIFEST`, so the whole API graph — including `@edgecms/schemas` and
  `@edgecms/plugin-sdk`, which an `onResolve` plugin remaps to their `src/` directories — is
  inlined into `dist/app.js`. The packed tarball therefore imports nothing from
  `edgecms-api`. `scripts/check-package.mjs` enforces this for `dist/index.js`.
- **Type declarations are not.** `dist/index.d.ts` is a verbatim copy of `src/index.ts`, so
  the twelve `edgecms-api/*` specifiers ship in the published declarations. They resolve
  only through the `paths` map in `tsconfig.json`, which an external consumer does not have.
  Consequence for a consumer installed from npm with `skipLibCheck: true`: `tsc` reports no
  error, and `App`, `Env`, `CreateAppOptions`, `BootstrapOptions`, `PluginRuntime`,
  `PluginRegistry`, `MetricsRegistry` and `MetricSink` all degrade to `any`, which silently
  voids the Eden Treaty route typing this package exists to provide. With
  `skipLibCheck: false` the same consumer gets `TS2307 Cannot find module 'edgecms-api/app'`
  and eleven siblings.

`src/__tests__/packed-consumer.test.ts` does not catch this: its temp consumer tsconfig
injects `paths` entries for every `edgecms-api/*` specifier back into `apps/api/src`, so the
"outside the monorepo" typecheck still resolves aliases the published tarball cannot supply.

Known follow-up before registry publication: emit a rewritten, alias-free `dist/index.d.ts`
(follow the `edgecms-api/*` imports into the bundle and re-point them at the inlined
declarations), and drop the `paths` shim from the packed-consumer test so it fails until that
is true. See `.fallowrc.jsonc` → `ignoreDependencies` for why the specifier is not declared
as a dependency instead.

## Status

Package shape is qualified locally. Registry publication requires explicit release approval.
