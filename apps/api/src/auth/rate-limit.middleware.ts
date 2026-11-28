import { scheduleDeferredWork } from '@/commands/deferred-work'

const buckets = new Map<string, { count: number; resetAt: number }>()
const MAX_BUCKETS = 5000
const PRUNE_TARGET_SIZE = 4000
const KV_RATE_LIMIT_PREFIX = 'rate-limit:'

type RateLimitResult = { allowed: boolean; remaining: number; resetAt: number }
export type RateLimitPolicy = { windowMs: number; limit: number }
const DEFAULT_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 120 }
const AUTH_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 30 }
const ADMIN_MUTATION_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 60 }
const AI_COMMAND_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 20 }
const PUBLIC_READ_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 300 }
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function pruneExpiredBuckets(now: number): void {
  for (const [key, bucket] of buckets) {
    if (now >= bucket.resetAt) {
      buckets.delete(key)
    }
  }
}

function enforceBucketLimit(now: number): void {
  if (buckets.size <= MAX_BUCKETS) {
    return
  }
  pruneExpiredBuckets(now)
  if (buckets.size <= MAX_BUCKETS) {
    return
  }
  const sorted = [...buckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt)
  for (const [key] of sorted) {
    buckets.delete(key)
    if (buckets.size <= PRUNE_TARGET_SIZE) {
      break
    }
  }
}

export function getRateLimitKey(
  pathname: string,
  method: string,
  actorId: string | undefined,
  tenantSlug?: string,
  clientIp?: string
): string {
  const tenantScope = tenantSlug ?? 'global'
  const identity = actorId ? `user:${actorId}` : clientIp ? `ip:${clientIp}` : 'anon:shared'
  const normalizedPath = normalizePathForRateLimit(pathname)
  return `${tenantScope}:${identity}:${method.toUpperCase()}:${normalizedPath}`
}

/** Rate-limit surfaces; hosts set per-tenant policies per category (HS-07). */
export type RateLimitCategory = 'auth' | 'ai_command' | 'admin_mutation' | 'public_read' | 'default'

/** Framework policies, used when no host policy applies. */
export const DEFAULT_RATE_LIMIT_POLICIES: Readonly<Record<RateLimitCategory, RateLimitPolicy>> = {
  auth: AUTH_POLICY,
  ai_command: AI_COMMAND_POLICY,
  admin_mutation: ADMIN_MUTATION_POLICY,
  public_read: PUBLIC_READ_POLICY,
  default: DEFAULT_POLICY,
}

const AUTH_RATE_LIMIT_ROOT = '/api/auth'
const AI_COMMAND_PATH_SUFFIXES = ['/admin/ai/command', '/admin/ai/workflow']
const AI_COMMAND_PATHS = ['/api/admin/ai/command', '/api/admin/ai/workflow']

export function getRateLimitCategory(pathname: string, method: string): RateLimitCategory {
  const isSafeMethod = SAFE_METHODS.has(method.toUpperCase())
  // `/api/auth` (and nested) plus the exact `/api/csrf` endpoint share the auth budget.
  if (
    pathname === AUTH_RATE_LIMIT_ROOT ||
    pathname.startsWith(`${AUTH_RATE_LIMIT_ROOT}/`) ||
    pathname === '/api/csrf'
  ) {
    return 'auth'
  }
  if (AI_COMMAND_PATHS.includes(pathname) || AI_COMMAND_PATH_SUFFIXES.some((suffix) => pathname.endsWith(suffix))) {
    return 'ai_command'
  }
  if (!isSafeMethod && (pathname.startsWith('/api/admin/') || pathname.includes('/admin/'))) {
    return 'admin_mutation'
  }
  if (isSafeMethod && (pathname.startsWith('/api/public/') || pathname.includes('/public/'))) {
    return 'public_read'
  }
  return 'default'
}

export function getRateLimitPolicy(pathname: string, method: string): RateLimitPolicy {
  return DEFAULT_RATE_LIMIT_POLICIES[getRateLimitCategory(pathname, method)]
}

/**
 * Bucket shared by every caller of one tenant in one category (HS-07
 * `tenantLimit`), so a tenant's total is capped without touching other tenants.
 */
export function getTenantRateLimitKey(tenantSlug: string, category: RateLimitCategory): string {
  return `tenant-total:${tenantSlug}:${category}`
}

/**
 * Fast synchronous check against local isolate memory (L1).
 * Returns a RateLimitResult if the key has already exhausted its limit in this window,
 * or null if the key is within limit or has no L1 record.
 */
// Rate-limit L1 pre-check; retained for limiter callers/tests (consumeRateLimitDistributed inlines the same logic).
// fallow-ignore-next-line unused-export
export function checkRateLimitL1(
  key: string,
  limit: number,
  now = Date.now()
): RateLimitResult | null {
  const l1Bucket = buckets.get(key)
  if (l1Bucket && now < l1Bucket.resetAt && l1Bucket.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: l1Bucket.resetAt }
  }
  return null
}

export function consumeRateLimit(
  key: string,
  now = Date.now(),
  windowMs = 60_000,
  limit = 120
): RateLimitResult {
  enforceBucketLimit(now)
  const bucket = buckets.get(key)
  if (!bucket || now >= bucket.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs })
    return { allowed: true, remaining: limit - 1, resetAt: now + windowMs }
  }

  if (bucket.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: bucket.resetAt }
  }

  bucket.count += 1
  buckets.set(key, bucket)
  return { allowed: true, remaining: Math.max(0, limit - bucket.count), resetAt: bucket.resetAt }
}

export async function consumeRateLimitDistributed(
  key: string,
  options?: {
    kv?: KVNamespace
    now?: number
    windowMs?: number
    limit?: number
    /** Request/handler context carrying `waitUntil`: KV persists detach via scheduleDeferredWork. */
    source?: unknown
  }
): Promise<RateLimitResult> {
  const now = options?.now ?? Date.now()
  const windowMs = options?.windowMs ?? 60_000
  const limit = options?.limit ?? 120
  const kv = options?.kv
  const source = options?.source

  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return consumeRateLimit(key, now, windowMs, limit)
  }

  // L1 short-circuit: if local isolate already recorded limit exhaustion in this window,
  // reject immediately to avoid redundant KV read latency.
  const l1Bucket = buckets.get(key)
  if (l1Bucket && now < l1Bucket.resetAt && l1Bucket.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: l1Bucket.resetAt }
  }

  const kvKey = `${KV_RATE_LIMIT_PREFIX}${key}`
  const resetAt = now + windowMs

  const syncL1 = (count: number, bucketResetAt: number): void => {
    enforceBucketLimit(now)
    buckets.set(key, { count, resetAt: bucketResetAt })
  }

  const persistCounter = (state: string, ttlSeconds: number): void => {
    const write = kv.put(kvKey, state, { expirationTtl: ttlSeconds })
    if (source !== undefined) {
      // Non-blocking: isolate L1 is already in sync; KV write follows via waitUntil.
      scheduleDeferredWork(source, write as Promise<unknown>, 'rate-limit-persist')
      return
    }
  }

  try {
    const raw = await kv.get(kvKey)
    if (!raw) {
      const nextState = JSON.stringify({ count: 1, resetAt })
      syncL1(1, resetAt)
      if (source !== undefined) {
        persistCounter(nextState, Math.max(1, Math.ceil(windowMs / 1000)))
      } else {
        await kv.put(kvKey, nextState, { expirationTtl: Math.max(1, Math.ceil(windowMs / 1000)) })
      }
      return { allowed: true, remaining: limit - 1, resetAt }
    }

    const parsed = JSON.parse(raw) as { count?: number; resetAt?: number }
    const existingCount = typeof parsed.count === 'number' ? parsed.count : 0
    const existingResetAt = typeof parsed.resetAt === 'number' ? parsed.resetAt : resetAt

    if (now >= existingResetAt) {
      const nextState = JSON.stringify({ count: 1, resetAt })
      syncL1(1, resetAt)
      if (source !== undefined) {
        persistCounter(nextState, Math.max(1, Math.ceil(windowMs / 1000)))
      } else {
        await kv.put(kvKey, nextState, { expirationTtl: Math.max(1, Math.ceil(windowMs / 1000)) })
      }
      return { allowed: true, remaining: limit - 1, resetAt }
    }

    if (existingCount >= limit) {
      syncL1(existingCount, existingResetAt)
      return { allowed: false, remaining: 0, resetAt: existingResetAt }
    }

    const updatedCount = existingCount + 1
    const ttlSeconds = Math.max(1, Math.ceil((existingResetAt - now) / 1000))
    syncL1(updatedCount, existingResetAt)
    if (source !== undefined) {
      persistCounter(JSON.stringify({ count: updatedCount, resetAt: existingResetAt }), ttlSeconds)
    } else {
      await kv.put(kvKey, JSON.stringify({ count: updatedCount, resetAt: existingResetAt }), {
        expirationTtl: ttlSeconds,
      })
    }
    return {
      allowed: true,
      remaining: Math.max(0, limit - updatedCount),
      resetAt: existingResetAt,
    }
  } catch {
    // Fail-open to in-memory limiter when distributed backend is unavailable.
    return consumeRateLimit(key, now, windowMs, limit)
  }
}

export function __resetRateLimitState() {
  buckets.clear()
}

function normalizePathForRateLimit(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean)
  if (segments.length === 0) return '/'
  if (segments[0] !== 'api') return `/${segments[0]}`

  if (segments[1] === 'tenants' && segments[3] === 'api' && segments[4] === 'admin') {
    return `/api/tenants/:tenant/api/admin/${segments[5] ?? 'root'}`
  }
  if (segments[1] === 'admin') {
    return `/api/admin/${segments[2] ?? 'root'}`
  }
  return `/api/${segments[1] ?? 'root'}`
}
