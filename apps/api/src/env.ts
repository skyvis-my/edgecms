/**
 * Cloudflare Worker environment bindings.
 * These correspond to wrangler bindings used by the API worker.
 */
export interface Env {
  DB: D1Database
  CACHE: KVNamespace
  MEDIA: R2Bucket
  ASSET_VECTORS?: VectorizeIndex
  ASSETS: Fetcher
  PUBLISH_SCHEDULER: DurableObjectNamespace
  WEBHOOK_QUEUE: Queue
  BETTER_AUTH_SECRET?: string
  QWEN_API_KEY?: string
  GEMINI_API_KEY?: string
  AI_GATEWAY_URL?: string
  AI_GATEWAY_ROUTE_ID?: string
  AI_GATEWAY_GUARDRAILS_PROFILE_ID?: string
  CF_API_TOKEN?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  SUPER_ADMIN_EMAILS?: string
  SUPER_ADMIN_DEV_MODE?: string
}
