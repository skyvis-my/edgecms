import { CACHE_NAMESPACE, getMemoryTTL } from '@/cache/cache-config'

type CorsEntry = { value: string | null; expiresAtMs: number }
const corsCache = new Map<string, CorsEntry>()

function getCorsCacheTTLMs(): number {
  return getMemoryTTL(CACHE_NAMESPACE.CORS) * 1000
}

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
    expiresAtMs: Date.now() + getCorsCacheTTLMs(),
  })
  return value
}

export function __resetCorsCacheForTests(): void {
  corsCache.clear()
}
