const CORS_CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

type CorsEntry = { value: string | null; expiresAtMs: number }
const corsCache = new Map<string, CorsEntry>()

export async function getCachedCorsOrigin(
  tenantSlug: string,
  resolver: (slug: string) => Promise<string | null>
): Promise<string | null> {
  const cached = corsCache.get(tenantSlug)
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.value
  }

  const value = await resolver(tenantSlug)
  corsCache.set(tenantSlug, {
    value,
    expiresAtMs: Date.now() + CORS_CACHE_TTL_MS,
  })
  return value
}

export function __resetCorsCacheForTests(): void {
  corsCache.clear()
}
