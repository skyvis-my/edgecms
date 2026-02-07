const buckets = new Map<string, { count: number; resetAt: number }>()

export function getRateLimitKey(
  pathname: string,
  actorId: string | undefined,
  tenantSlug?: string
): string {
  return `${tenantSlug ?? 'global'}:${actorId ?? 'anon'}:${pathname}`
}

export function consumeRateLimit(
  key: string,
  now = Date.now(),
  windowMs = 60_000,
  limit = 120
): { allowed: boolean; remaining: number; resetAt: number } {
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

export function __resetRateLimitState() {
  buckets.clear()
}
