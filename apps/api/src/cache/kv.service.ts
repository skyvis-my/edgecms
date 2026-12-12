import type { CacheMetadataTracker } from '@/cache/cache-metadata'
import { CACHE_NAMESPACE, getMemoryTTL, type CacheNamespace } from '@/cache/cache-config'
import { LRUMemoryCache } from '@/cache/memory-cache'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

const MEMORY_CACHE_MAX_BYTES = 8 * 1024 * 1024 // 8 MB: well clear of the 128 MB isolate limit

const memorySnapshotCache = new LRUMemoryCache({ maxSizeBytes: MEMORY_CACHE_MAX_BYTES })

const inFlightKVReads = new Map<string, Promise<unknown | null>>()
const inFlightVersionReads = new Map<string, Promise<number>>()
const inFlightGetOrSet = new Map<string, Promise<unknown | null>>()

const VERSION_CACHE_TTL_SECONDS = 10

function versionCacheKey(collectionSlug: string, locale: string, tenantScope?: string): string {
  return tenantScope
    ? `__ver:${tenantScope}:${collectionSlug}:${locale}`
    : `__ver:global:${collectionSlug}:${locale}`
}

function writeFrozenMemorySnapshot(
  key: string,
  value: unknown,
  ttlSeconds: number,
  sizeBytes: number
): void {
  memorySnapshotCache.setFrozen(key, value, ttlSeconds, sizeBytes)
}

function readMemorySnapshot(key: string): unknown | null {
  return memorySnapshotCache.getFrozen(key)
}


export const kvService = {
  __resetInMemorySnapshotCacheForTests() {
    memorySnapshotCache.clear()
    inFlightKVReads.clear()
    inFlightVersionReads.clear()
    inFlightGetOrSet.clear()
  },

  getMemoryCacheStats() {
    return memorySnapshotCache.stats()
  },

  async getCurrentVersion(
    kv: KVNamespace,
    collectionSlug: string,
    locale: string,
    tenantScope?: string
  ): Promise<number> {
    const cacheKey = versionCacheKey(collectionSlug, locale, tenantScope)
    const cached = memorySnapshotCache.getFrozen(cacheKey)
    if (typeof cached === 'number' && Number.isInteger(cached) && cached >= 1) {
      return cached
    }
    const versionKey = tenantScope
      ? `${tenantScope}:version:${collectionSlug}:${locale}`
      : `version:${collectionSlug}:${locale}`

    const inFlight = inFlightVersionReads.get(versionKey)
    if (inFlight) return inFlight

    const readPromise = (async () => {
      try {
        const versionStr = await kv.get(versionKey)
        const version = versionStr ? Number.parseInt(versionStr, 10) : 1
        const normalized = Number.isInteger(version) && version >= 1 ? version : 1
        memorySnapshotCache.setFrozen(cacheKey, normalized, VERSION_CACHE_TTL_SECONDS, 16)
        return normalized
      } finally {
        inFlightVersionReads.delete(versionKey)
      }
    })()

    inFlightVersionReads.set(versionKey, readPromise)
    return readPromise
  },

  async incrementVersion(
    kv: KVNamespace,
    collectionSlug: string,
    locale: string,
    tenantScope?: string
  ): Promise<number> {
    const currentVersion = await this.getCurrentVersion(kv, collectionSlug, locale, tenantScope)
    const newVersion = currentVersion + 1
    const versionKey = tenantScope
      ? `${tenantScope}:version:${collectionSlug}:${locale}`
      : `version:${collectionSlug}:${locale}`

    await kv.put(versionKey, newVersion.toString())
    inFlightVersionReads.delete(versionKey)
    memorySnapshotCache.setFrozen(
      versionCacheKey(collectionSlug, locale, tenantScope),
      newVersion,
      VERSION_CACHE_TTL_SECONDS,
      16
    )
    return newVersion
  },

  getVersionedKey(baseKey: string, version: number, tenantScope?: string): string {
    return tenantScope ? `${tenantScope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  },

  async getSnapshot(
    kv: KVNamespace,
    key: string,
    tracker?: CacheMetadataTracker,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<unknown | null> {
    const inMemoryValue = readMemorySnapshot(key)
    if (inMemoryValue !== null) {
      incrementMetric('cache_hits_total', { layer: 'memory' })
      tracker?.recordHit('memory')
      return inMemoryValue
    }
    const inFlight = inFlightKVReads.get(key)
    if (inFlight) {
      const result = await inFlight
      if (result !== null) {
        incrementMetric('cache_hits_total', { layer: 'kv' })
        tracker?.recordHit('kv')
        return result
      }
      return null
    }

    const readPromise = (async () => {
      try {
        incrementMetric('cache_misses_total', { layer: 'memory' })
        const value = await kv.get(key)
        if (!value) {
          incrementMetric('cache_misses_total', { layer: 'kv' })
          return null
        }
        try {
          const parsed = JSON.parse(value)
          // Honor embedded dynamicTTL (capped to next scheduled transition
          // at put time) instead of pinning the full ceiling in-isolate.
          const embedded =
            typeof parsed === 'object' && parsed !== null
              ? (parsed as { cache?: { dynamicTTL?: unknown } }).cache?.dynamicTTL
              : undefined
          const ceiling = getMemoryTTL(namespace)
          const l1TTL =
            typeof embedded === 'number' && Number.isFinite(embedded)
              ? Math.min(ceiling, Math.max(5, Math.floor(embedded)))
              : ceiling
          writeFrozenMemorySnapshot(key, parsed, l1TTL, value.length * 2)
          return parsed
        } catch {
          logger.error('snapshot_json_parse_failed', { key })
          return null
        }
      } finally {
        inFlightKVReads.delete(key)
      }
    })()

    inFlightKVReads.set(key, readPromise)
    const result = await readPromise
    if (result !== null) {
      incrementMetric('cache_hits_total', { layer: 'kv' })
      tracker?.recordHit('kv')
    }
    return result
  },

  async putSnapshot(
    kv: KVNamespace,
    key: string,
    data: unknown,
    ttl: number,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<void> {
    inFlightKVReads.delete(key)
    inFlightGetOrSet.delete(key)
    const boundedTTL = Math.max(60, Math.min(ttl, 3600))
    const serialized = JSON.stringify(data)
    // L1 first: KV write throttling must not leave the isolate empty-handed
    // (every next request would regenerate from D1 and retry the put).
    writeFrozenMemorySnapshot(key, data, getMemoryTTL(namespace), serialized.length * 2)
    await kv.put(key, serialized, { expirationTtl: boundedTTL })
  },

  async deleteSnapshot(kv: KVNamespace, key: string): Promise<void> {
    inFlightKVReads.delete(key)
    inFlightGetOrSet.delete(key)
    await kv.delete(key)
    memorySnapshotCache.delete(key)
  },

  async getOrSet<T>(
    kv: KVNamespace,
    key: string,
    factory: () => Promise<T | null>,
    ttl: number,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT,
    tracker?: CacheMetadataTracker
  ): Promise<T | null> {
    const inFlightEarly = inFlightGetOrSet.get(key)
    if (inFlightEarly) {
      return inFlightEarly as Promise<T | null>
    }

    const cached = await this.getSnapshot(kv, key, tracker, namespace)
    if (cached !== null) {
      return cached as T
    }

    const inFlight = inFlightGetOrSet.get(key)
    if (inFlight) {
      return inFlight as Promise<T | null>
    }

    const promise = (async () => {
      try {
        const fresh = await factory()
        if (fresh === null || fresh === undefined) {
          return null
        }
        await this.putSnapshot(kv, key, fresh, ttl, namespace)
        return fresh
      } finally {
        inFlightGetOrSet.delete(key)
      }
    })()

    inFlightGetOrSet.set(key, promise)
    return promise
  },
}
