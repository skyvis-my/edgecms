/**
 * Cloudflare Worker environment bindings.
 * These correspond to wrangler bindings used by the API worker.
 */
export interface Env {
  /** Deploy environment marker set via wrangler [vars] (development/staging/production). */
  ENVIRONMENT?: string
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
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ROUTE_ID?: string
  AI_GATEWAY_GUARDRAILS_PROFILE_ID?: string
  ENABLE_AI_IMPORT_REVIEW?: string
  EDGE_PLUGINS_JSON?: string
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

/**
 * Dev/test detection for boot validation. Deployed environments set
 * ENVIRONMENT via wrangler [vars] ("staging"/"production"); when the marker is
 * absent (bare unit tests, local tooling) validation stays relaxed so partial
 * env fixtures keep working.
 */
export function isDevEnvironment(env: Partial<Env> | undefined): boolean {
  const marker = (env?.ENVIRONMENT ?? '').trim().toLowerCase()
  return marker.length === 0 || DEV_ENVIRONMENT_MARKERS.has(marker)
}

/**
 * Fail fast when required Cloudflare bindings are missing in a deployed
 * environment. No-op in dev/test (see isDevEnvironment).
 */
export function validateEnvBindings(env: Partial<Env> | undefined): void {
  if (isDevEnvironment(env)) return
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
