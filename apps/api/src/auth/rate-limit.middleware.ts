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

export type RateLimitCategory = 'auth' | 'ai_command' | 'admin_mutation' | 'public_read' | 'default'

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

export function getTenantRateLimitKey(tenantSlug: string, category: RateLimitCategory): string {
  return `tenant-total:${tenantSlug}:${category}`
}

function blockedByLocalBucket(key: string, now: number, limit: number): RateLimitResult | null {
  const l1Bucket = buckets.get(key)
  if (l1Bucket && now < l1Bucket.resetAt && l1Bucket.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: l1Bucket.resetAt }
  }
  return null
}

// fallow-ignore-next-line unused-export
export function checkRateLimitL1(
  key: string,
  limit: number,
  now = Date.now()
): RateLimitResult | null {
  return blockedByLocalBucket(key, now, limit)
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

function isDistributedKv(kv: KVNamespace | undefined): kv is KVNamespace {
  return !!kv && typeof kv.get === 'function' && typeof kv.put === 'function'
}

function syncLocalBucket(key: string, now: number, count: number, resetAt: number): void {
  enforceBucketLimit(now)
  buckets.set(key, { count, resetAt })
}

function parseKvCounter(raw: string, fallbackResetAt: number): { count: number; resetAt: number } {
  const parsed = JSON.parse(raw) as { count?: number; resetAt?: number }
  return {
    count: typeof parsed.count === 'number' ? parsed.count : 0,
    resetAt: typeof parsed.resetAt === 'number' ? parsed.resetAt : fallbackResetAt,
  }
}

type DistributedPlan = {
  count: number
  resetAt: number
  result: RateLimitResult
  write?: { state: string; ttlSeconds: number }
}

function freshWindowPlan(now: number, windowMs: number, limit: number): DistributedPlan {
  const resetAt = now + windowMs
  return {
    count: 1,
    resetAt,
    write: {
      state: JSON.stringify({ count: 1, resetAt }),
      ttlSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
    },
    result: { allowed: true, remaining: limit - 1, resetAt },
  }
}

function planDistributedCounter(
  raw: string | null,
  now: number,
  windowMs: number,
  limit: number
): DistributedPlan {
  if (!raw) {
    return freshWindowPlan(now, windowMs, limit)
  }
  const existing = parseKvCounter(raw, now + windowMs)
  if (now >= existing.resetAt) {
    return freshWindowPlan(now, windowMs, limit)
  }
  if (existing.count >= limit) {
    return {
      count: existing.count,
      resetAt: existing.resetAt,
      result: { allowed: false, remaining: 0, resetAt: existing.resetAt },
    }
  }
  const count = existing.count + 1
  return {
    count,
    resetAt: existing.resetAt,
    write: {
      state: JSON.stringify({ count, resetAt: existing.resetAt }),
      ttlSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    },
    result: {
      allowed: true,
      remaining: Math.max(0, limit - count),
      resetAt: existing.resetAt,
    },
  }
}

export async function consumeRateLimitDistributed(
  key: string,
  options?: {
    kv?: KVNamespace
    now?: number
    windowMs?: number
    limit?: number
    source?: unknown
  }
): Promise<RateLimitResult> {
  const now = options?.now ?? Date.now()
  const windowMs = options?.windowMs ?? 60_000
  const limit = options?.limit ?? 120
  const kv = options?.kv
  const source = options?.source

  if (!isDistributedKv(kv)) {
    return consumeRateLimit(key, now, windowMs, limit)
  }

  const blocked = blockedByLocalBucket(key, now, limit)
  if (blocked) {
    return blocked
  }

  const kvKey = `${KV_RATE_LIMIT_PREFIX}${key}`
  try {
    const plan = planDistributedCounter(await kv.get(kvKey), now, windowMs, limit)
    syncLocalBucket(key, now, plan.count, plan.resetAt)
    if (plan.write) {
      const write = kv.put(kvKey, plan.write.state, { expirationTtl: plan.write.ttlSeconds })
      if (source === undefined) {
        await write
      } else {
        scheduleDeferredWork(source, write as Promise<unknown>, 'rate-limit-persist')
      }
    }
    return plan.result
  } catch {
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
