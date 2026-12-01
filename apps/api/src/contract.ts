import type { createApp } from './app'
import type { publicController } from './public/public.controller'

/**
 * Full worker app (API + admin static assets). NOTE: `App['~Routes']` widens to `any`
 * because `createApp` returns a locally-typed Elysia instance, so a treaty built from
 * `App` alone cannot see response shapes. See `PublicContractRoutes` for the typed slice.
 */
export type App = ReturnType<typeof createApp>

/**
 * Type store for the public read routes, taken from the controller instance itself
 * (`app['~Routes']` in Eden's `{ path: { method: { body, query, params, headers, response } } }`
 * shape). This is the channel that makes the populate-truncation signal reachable from an
 * inferred client type: every public content route returns `PublicContentPayload`, whose
 * optional `populateTruncated` key lands in the response type rather than only in a header.
 *
 * Consumers may build `treaty(...)` against a runtime instance typed as
 * `ReturnType<typeof publicController>`; the type is exported here so a contract-level test
 * can prove the flag is reachable without depending on `App['~Routes']`.
 */
export type PublicContractRoutes = typeof publicController['~Routes']

export type { PublicContentPayload } from './public/public.service'
