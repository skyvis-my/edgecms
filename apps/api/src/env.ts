/**
 * Cloudflare Worker environment bindings.
 * These correspond to wrangler bindings used by the API worker.
 */
export interface Env {
  /** Deploy environment marker set via wrangler [vars] (development/staging/production). */
  ENVIRONMENT?: string
  /** Set to 'true' to serve the OpenAPI document at /api/docs. Off by default in every environment. */
  API_DOCS?: string
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
  ASSET_VECTORS?: VectorizeIndex
  /** Optional Analytics Engine dataset (edgecms_metrics); owner-gated, see wrangler.toml template. */
  ANALYTICS?: AnalyticsEngineDataset
  ASSETS: Fetcher
  PUBLISH_SCHEDULER: DurableObjectNamespace
  WEBHOOK_QUEUE: Queue
  BETTER_AUTH_SECRET?: string
  JWT_HS256_SECRET?: string
  JWT_ISSUER?: string
  JWT_AUDIENCE?: string
  JWT_REQUIRED_FOR_ADMIN?: string
  ENTRA_CLIENT_ID?: string
  ENTRA_CLIENT_SECRET?: string
  ENTRA_TENANT_ID?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
  /** Explicitly allow automatic routing to the most expensive model tier. */
  AI_ALLOW_HEAVY?: string
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ROUTE_ID?: string
  AI_GATEWAY_GUARDRAILS_PROFILE_ID?: string
  ENABLE_AI_IMPORT_REVIEW?: string
  EDGE_PLUGINS_JSON?: string
  /** Set to 'true' to log fingerprinted D1 queries (d1_query lines; param values never logged). */
  EDGE_DEBUG_QUERIES?: string
  /** Set to '1' to enable per-isolate public-cache warming on first request. Off by default (warming burst per isolate birth costs D1 reads + KV puts for latency only). */
  EDGE_CACHE_WARMING?: string
  EDGE_PLUGIN_HOOK_TIMEOUT_MS?: string
  CF_API_TOKEN?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_ZONE_ID?: string
  FRONTEND_REVALIDATE_URL?: string
  FRONTEND_REVALIDATE_SECRET?: string
  EDGECMS_API_KEY?: string
  MCP_API_KEY?: string
  SUPER_ADMIN_EMAILS?: string
  SUPER_ADMIN_DEV_MODE?: string
  SIGNUP_POLICY?: string
  AUTH_EMAIL_SENDER?: string
  PREVIEW_SECRET?: string
  WEBHOOK_ALLOWED_HOSTS?: string
  CORS_ALLOWED_ORIGINS?: string
  ADMIN_CORS_ALLOWED_ORIGINS?: string
  PUBLIC_CORS_ALLOWED_ORIGINS?: string
  BASE_URL?: string
  HSTS_MAX_AGE_SECONDS?: string
  HSTS_INCLUDE_SUBDOMAINS?: string
  HSTS_PRELOAD?: string
}

export const envSchema = {
  BETTER_AUTH_SECRET: 'string',
  JWT_HS256_SECRET: 'string',
  JWT_ISSUER: 'string',
  JWT_AUDIENCE: 'string',
  JWT_REQUIRED_FOR_ADMIN: 'string',
  ENTRA_CLIENT_ID: 'string',
  ENTRA_CLIENT_SECRET: 'string',
  ENTRA_TENANT_ID: 'string',
  GOOGLE_CLIENT_ID: 'string',
  GOOGLE_CLIENT_SECRET: 'string',
  QWEN_API_KEY: 'string',
  GEMINI_API_KEY: 'string',
  AI_ALLOW_HEAVY: 'string',
  AI_GATEWAY_URL: 'string',
  AI_GATEWAY_ROUTE_ID: 'string',
  AI_GATEWAY_GUARDRAILS_PROFILE_ID: 'string',
  ENABLE_AI_IMPORT_REVIEW: 'string',
  EDGE_PLUGINS_JSON: 'string',
  EDGE_PLUGIN_HOOK_TIMEOUT_MS: 'string',
  WEBHOOK_ALLOWED_HOSTS: 'string',
  SUPER_ADMIN_EMAILS: 'string',
  SUPER_ADMIN_DEV_MODE: 'string',
  CORS_ALLOWED_ORIGINS: 'string',
  ADMIN_CORS_ALLOWED_ORIGINS: 'string',
  PUBLIC_CORS_ALLOWED_ORIGINS: 'string',
  BASE_URL: 'string',
  HSTS_MAX_AGE_SECONDS: 'string',
  HSTS_INCLUDE_SUBDOMAINS: 'string',
  HSTS_PRELOAD: 'string',
  CF_API_TOKEN: 'string',
  CLOUDFLARE_ACCOUNT_ID: 'string',
  EDGECMS_API_KEY: 'string',
  MCP_API_KEY: 'string',
} as const

/**
 * Bindings that must be present for the worker to serve traffic in deployed
 * (non-dev) environments. Validated at boot so a misconfigured deploy fails
 * fast with a clear message instead of throwing per-request deep in handlers.
 * WEBHOOK_QUEUE/PUBLISH_SCHEDULER are included because the cron recovery
 * sweeps silently no-op without them (outbox relay and schedule intents).
 */
export const REQUIRED_ENV_BINDINGS = [
  'DB',
  'CACHE',
  'MEDIA',
  'ASSETS',
  'WEBHOOK_QUEUE',
  'PUBLISH_SCHEDULER',
] as const

const DEV_ENVIRONMENT_MARKERS = new Set(['development', 'dev', 'local', 'test'])

function readEnvironmentMarker(env: Partial<Env> | undefined): string {
  return (env?.ENVIRONMENT ?? '').trim().toLowerCase()
}

/**
 * Dev/test detection for security grants (trusted localhost origins, admin
 * CORS seeding, the super-admin dev bypass).
 *
 * FAILS CLOSED: only a recognised marker in `ENVIRONMENT` grants dev. An
 * absent, blank or misspelled marker (for example `Prod`, or a worker deployed
 * without an explicit `--env`) is treated as deployed, because granting dev on
 * "unknown" would mean the default state of a misconfigured worker is the most
 * permissive one.
 */
export function isDevEnvironment(env: Partial<Env> | undefined): boolean {
  return DEV_ENVIRONMENT_MARKERS.has(readEnvironmentMarker(env))
}

/**
 * Whether boot-time binding validation may be skipped.
 *
 * Deliberately wider than `isDevEnvironment`: an unmarked env is a bare unit
 * test or local tooling process rather than a deploy, and partial fixtures
 * must keep working. This is a fail-fast convenience, not a privilege, so it
 * does not widen any of the grants `isDevEnvironment` controls.
 */
function relaxesBindingValidation(env: Partial<Env> | undefined): boolean {
  return isDevEnvironment(env) || readEnvironmentMarker(env).length === 0
}

/**
 * Fail fast when required Cloudflare bindings are missing in a deployed
 * environment. No-op in dev/test (see `relaxesBindingValidation`).
 */
export function validateEnvBindings(env: Partial<Env> | undefined): void {
  if (relaxesBindingValidation(env)) return
  const missing = REQUIRED_ENV_BINDINGS.filter((name) => {
    const value = env?.[name]
    return value === undefined || value === null
  })
  if (missing.length > 0) {
    throw new Error(
      `Missing required Cloudflare bindings: ${missing.join(', ')}. ` +
        `Check the [env.${env?.ENVIRONMENT ?? 'unknown'}] section of wrangler.toml ` +
        '(d1_databases, kv_namespaces, r2_buckets, assets, queues.producers, durable_objects.bindings).'
    )
  }
}
