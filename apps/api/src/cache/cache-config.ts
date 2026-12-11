export const CACHE_NAMESPACE = {
  CONTENT: 'content',
  COLLECTION: 'collection',
  CORS: 'cors',
  API: 'api',
} as const

export type CacheNamespace = (typeof CACHE_NAMESPACE)[keyof typeof CACHE_NAMESPACE]

const MEMORY_TTL_SECONDS: Record<CacheNamespace, number> = {
  // Content snapshots are version-keyed (a publish bumps the key), and the
  // KV-hit path now caps L1 by the embedded dynamicTTL — so the ceiling can
  // be 300s without serving past a scheduled transition.
  content: 300,
  collection: 300,
  cors: 300,
  api: 30,
}

const DEFAULT_MEMORY_TTL_SECONDS = 30

export function getMemoryTTL(namespace: CacheNamespace): number {
  return MEMORY_TTL_SECONDS[namespace] ?? DEFAULT_MEMORY_TTL_SECONDS
}
