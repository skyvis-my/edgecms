# @edgecms/runtime

Private internal package providing the EdgeCMS runtime as a consumable artifact for external Worker consumers.

> **Private package.** Not published to npm. Available only within the EdgeCMS monorepo for local tarball qualification tests.

## What this package provides

- `createApp(options?)` — Elysia application factory that serves all EdgeCMS routes
- `bootstrapApp(options?)` — Worker lifecycle bootstrap (env validation, plugin loading, metric config)
- `type App` — the `createApp()` return type; see "Eden Treaty client" for what it does and
  does not carry across the published declaration boundary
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

**Known limitation:** `App` is `ReturnType<typeof createApp>`, and the route tree of the
composed Elysia app is not preserved by that indirection. `treaty<App>` therefore resolves
every path through an index signature — calls compile and run, but route names, bodies and
response shapes are not type-checked. Verified against both the `apps/api` sources and the
shipped declarations. Typing the contract needs a declared route-surface type in `apps/api`;
until then do not describe this package as delivering typed Eden endpoints.

## Build

```bash
bun run --filter @edgecms/runtime build
```

## Status

Package shape is qualified locally. Registry publication requires explicit release approval.
