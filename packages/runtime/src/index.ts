/**
 * @edgecms/runtime — Public entry point
 *
 * Re-exports the EdgeCMS application factory, bootstrap helper, and public types.
 *
 * KNOWN LIMITATION — `App` does NOT carry a usable Elysia route schema for Eden
 * Treaty clients across this package boundary. `App` is `ReturnType<typeof createApp>`,
 * and the composed app's route tree is not preserved by that indirection once it
 * crosses into shipped declarations: `treaty<App>` resolves every path through an index
 * signature, so calls compile and run, but route names, request bodies, and response
 * shapes are NOT type-checked. Do not describe this package as delivering typed Eden
 * endpoints. See README.md → "Eden Treaty client (admin)" for the full note, and
 * src/__tests__/packed-consumer.test.ts (route-name probes are deliberately absent
 * because App carries no route keys) for the proof. Typing the contract needs a
 * declared route-surface type on the API side; tracked separately.
 *
 * Usage in a Cloudflare Worker consumer:
 *
 * ```ts
 * import { createApp, bootstrapApp } from '@edgecms/runtime'
 * import type { App } from '@edgecms/runtime'
 *
 * const app = createApp()
 *
 * export default {
 *   async fetch(request: Request, env: Env, ctx: ExecutionContext) {
 *     await bootstrapApp({ env })
 *     return app.fetch(request, env, ctx)
 *   }
 * }
 * ```
 */

// Application factory — re-exported from the edgecms-api workspace package subpath exports.
export { createApp } from 'edgecms-api/app'
export type { App, CreateAppOptions } from 'edgecms-api/app'

// Bootstrap and lifecycle
export { bootstrapApp } from 'edgecms-api/runtime/bootstrap'
export type { BootstrapOptions, BootstrapResult } from 'edgecms-api/runtime/bootstrap'

// Environment bindings type
export type { Env } from 'edgecms-api/env'

// Plugin isolation support
export { createPluginRuntime } from 'edgecms-api/plugins/plugin-loader'
export type { PluginRuntime } from 'edgecms-api/plugins/plugin-loader'
export { createPluginRegistry } from 'edgecms-api/plugins/plugin-registry'
export type { PluginRegistry } from 'edgecms-api/plugins/plugin-registry'

// Metrics isolation support
export { createMetricsRegistry } from 'edgecms-api/observability/metrics'
export type { MetricSink, MetricsRegistry } from 'edgecms-api/observability/metrics'

// Worker state management (for testing)
export { ensureWorkerBootstrapped, resetWorkerBootstrapStateForTests } from 'edgecms-api'

