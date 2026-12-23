export interface Env {
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
  ASSET_VECTORS?: VectorizeIndex
  ASSETS: Fetcher
  PUBLISH_SCHEDULER: DurableObjectNamespace
  WEBHOOK_QUEUE: Queue
  BETTER_AUTH_SECRET?: string
  JWT_HS256_SECRET?: string
  JWT_ISSUER?: string
  JWT_AUDIENCE?: string
  JWT_REQUIRED_FOR_ADMIN?: string
  /** Set to 'true' to serve the OpenAPI document at /api/docs. Off by default. MAIN parity. */
  API_DOCS?: string
  ENTRA_CLIENT_ID?: string
  ENTRA_CLIENT_SECRET?: string
  ENTRA_TENANT_ID?: string
  /**
   * Optional ops echo of the Entra reply URL. Must equal
   * `${BASE_URL}/api/auth/callback/microsoft` when set (fails closed otherwise).
   */
  ENTRA_REDIRECT_URI?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  /** Public media / CDN origin for OSS self-host and Workers custom domains. */
  MEDIA_PUBLIC_BASE_URL?: string
  CDN_BASE_URL?: string
  CDN_PUBLIC_BASE_URL?: string
  /** Opt-in cache warming flags (Workers and OSS hosting). */
  ENABLE_PROMOTE_CACHE_WARMING?: string
  ENABLE_PUBLIC_CACHE_WARMING?: string
  /** Optional deploy id label for OSS hosting / co-version evidence. */
  EDGECMS_DEPLOY_ID?: string
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
  /** Explicitly allow automatic routing to the most expensive model tier. */
  AI_ALLOW_HEAVY?: string
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ROUTE_ID?: string
  AI_GATEWAY_GUARDRAILS_PROFILE_ID?: string
  ENABLE_AI_IMPORT_REVIEW?: string
  AUDIT_RETENTION_DAYS?: string
  EDGE_PLUGINS_JSON?: string
  /** Set to 'true' to log fingerprinted D1 queries (d1_query lines; param values never logged). */
  EDGE_DEBUG_QUERIES?: string
  /** Set to '1' to enable per-isolate public-cache warming on first request. Off by default. */
  EDGE_CACHE_WARMING?: string
  EDGE_PLUGIN_HOOK_TIMEOUT_MS?: string
  EDGE_METRICS_KV_SINK?: string
  CF_API_TOKEN?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_ZONE_ID?: string
  FRONTEND_REVALIDATE_URL?: string
  FRONTEND_REVALIDATE_SECRET?: string
  EDGECMS_API_KEY?: string
  MCP_API_KEY?: string
  /** R8 P1#10: tenant id/slug a static MCP key is bound to ('*' = any). Unset = legacy unbound (warn). */
  MCP_STATIC_KEY_TENANT_ID?: string
  SUPER_ADMIN_EMAILS?: string
  SUPER_ADMIN_DEV_MODE?: string
  SUPER_ADMIN_REQUIRE_MFA?: string
  ENVIRONMENT?: string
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
  ENTRA_REDIRECT_URI: 'string',
  GOOGLE_CLIENT_ID: 'string',
  GOOGLE_CLIENT_SECRET: 'string',
  MEDIA_PUBLIC_BASE_URL: 'string',
  CDN_BASE_URL: 'string',
  CDN_PUBLIC_BASE_URL: 'string',
  ENABLE_PROMOTE_CACHE_WARMING: 'string',
  ENABLE_PUBLIC_CACHE_WARMING: 'string',
  EDGECMS_DEPLOY_ID: 'string',
  QWEN_API_KEY: 'string',
  GEMINI_API_KEY: 'string',
  AI_ALLOW_HEAVY: 'string',
  AI_GATEWAY_URL: 'string',
  AI_GATEWAY_ROUTE_ID: 'string',
  AI_GATEWAY_GUARDRAILS_PROFILE_ID: 'string',
  ENABLE_AI_IMPORT_REVIEW: 'string',
  AUDIT_RETENTION_DAYS: 'string',
  EDGE_PLUGINS_JSON: 'string',
  EDGE_PLUGIN_HOOK_TIMEOUT_MS: 'string',
  EDGE_METRICS_KV_SINK: 'string',
  WEBHOOK_ALLOWED_HOSTS: 'string',
  SUPER_ADMIN_EMAILS: 'string',
  SUPER_ADMIN_DEV_MODE: 'string',
  SUPER_ADMIN_REQUIRE_MFA: 'string',
  ENVIRONMENT: 'string',
  SIGNUP_POLICY: 'string',
  AUTH_EMAIL_SENDER: 'string',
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
  MCP_STATIC_KEY_TENANT_ID: 'string',
} as const

const DEV_ENVIRONMENT_MARKERS = new Set(['development', 'dev', 'local', 'test'])

/**
 * Dev/test detection for security grants (e.g. the super-admin dev bypass).
 *
 * FAILS CLOSED: only a recognised marker in `ENVIRONMENT` grants dev. An
 * absent, blank or misspelled marker is treated as deployed, because
 * granting dev on "unknown" would make the default state of a
 * misconfigured worker the most permissive one.
 */
export function isDevEnvironment(env: Partial<Env> | undefined): boolean {
  return DEV_ENVIRONMENT_MARKERS.has((env?.ENVIRONMENT ?? '').trim().toLowerCase())
}
