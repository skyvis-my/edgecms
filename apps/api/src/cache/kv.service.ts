import type { CacheMetadataTracker } from '@/cache/cache-metadata'
import { CACHE_NAMESPACE, getMemoryTTL, type CacheNamespace } from '@/cache/cache-config'
import { LRUMemoryCache } from '@/cache/memory-cache'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

const MEMORY_CACHE_MAX_BYTES = 8 * 1024 * 1024 // 8 MB: well clear of the 128 MB isolate limit

const memorySnapshotCache = new LRUMemoryCache({ maxSizeBytes: MEMORY_CACHE_MAX_BYTES })

const inFlightKVReads = new Map<string, Promise<unknown | null>>()
const inFlightVersionReads = new Map<string, Promise<VersionRecord>>()
const inFlightGetOrSet = new Map<string, Promise<unknown | null>>()

const VERSION_CACHE_TTL_SECONDS = 10

/** R14 P1-21 (MAIN parity): Cloudflare KV keys are capped at 512 bytes. */
export const MAX_KV_KEY_BYTES = 512
const keyEncoder = new TextEncoder()

function isKeyWithinLimit(key: string, op: 'get' | 'put' | 'delete'): boolean {
  if (key.length <= 128 || keyEncoder.encode(key).length <= MAX_KV_KEY_BYTES) return true
  logger.warn('kv_key_exceeds_api_limit', { op, length: key.length, limit: MAX_KV_KEY_BYTES })
  incrementMetric('kv_key_too_long_total', { op })
  return false
}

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

const MEMORY_SNAPSHOT_TTL_MIN_SECONDS = 5

function memoryTtlForSnapshot(namespace: CacheNamespace, requestedTTL: number): number {
  const ceiling = getMemoryTTL(namespace)
  if (!Number.isFinite(requestedTTL)) return ceiling
  return Math.min(ceiling, Math.max(MEMORY_SNAPSHOT_TTL_MIN_SECONDS, Math.floor(requestedTTL)))
}

function readMemorySnapshot(key: string): unknown | null {
  return memorySnapshotCache.getFrozen(key)
}


/**
 * R8 P1#9 (MAIN parity): monotonic version counters. The previous
 * plain-put from an L1-cached baseline could REGRESS the counter on
 * KV error / stale L1, resurrecting invalidated v{n} snapshot keys.
 * High-water clamp + authoritative read + CAS retry + throw on
 * exhaustion (MAIN kv.service logic transplanted).
 */
const VERSION_HIGH_WATER_MAX_ENTRIES = 2000
const versionHighWater = new Map<string, number>()

/** Version keys whose binding rejected a `cas` option (fall back to plain puts). */
const casRejectedBindings = new WeakSet<object>()

/** Bound on read-modify-write attempts per incrementVersion call. */
const VERSION_INCREMENT_MAX_ATTEMPTS = 3

/**
 * Wall-clock pause before retry attempt N+1 (index 0 -> before attempt 2).
 *
 * Workers KV accepts one write per key per second, so a retry issued
 * immediately re-uses the window that just rejected the write and burns an
 * attempt. These delays are what make attempts 2 and 3 able to land; they are
 * paid only after a failure, never on the happy path.
 */
export const VERSION_INCREMENT_RETRY_DELAYS_MS: readonly number[] = [1_100, 2_200]

function retryDelayMs(delays: readonly number[], attempt: number): number {
  if (attempt >= delays.length) return delays[delays.length - 1] ?? 0
  return delays[attempt] ?? 0
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * `cas` is not declared in the pinned @cloudflare/workers-types
 * (KVNamespacePutOptions in 4.20260702.1 has only expiration/expirationTtl/
 * metadata, and getWithMetadata exposes `metadata`, not `metadatas`). The
 * runtime does support it, so the binding is narrowed through this local
 * structural type instead of `any`, and every path is feature-detected:
 * a binding without getWithMetadata, without a cas token, or one that throws
 * on the option degrades to a plain put guarded by the monotonic write above.
 */
type KvCasToken = string | number
type KvPutOptionsWithCas = KVNamespacePutOptions & { cas?: KvCasToken }
type CasAwareKvBinding = {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: KvPutOptionsWithCas): Promise<void>
  getWithMetadata?(
    key: string,
    options?: { cacheTtl?: number }
  ): Promise<
    | {
        value?: unknown
        metadata?: unknown
        metadatas?: unknown
      }
    | undefined
    | null
  >
}
type VersionRecord = { version: number; cas?: KvCasToken; degraded?: boolean }

function versionKey(collectionSlug: string, locale: string, tenantScope?: string): string {
  return tenantScope
    ? `${tenantScope}:version:${collectionSlug}:${locale}`
    : `version:${collectionSlug}:${locale}`
}

function toVersionNumber(raw: string | null | undefined): number {
  const parsed = raw ? Number.parseInt(raw, 10) : 1
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1
}

/** Monotonic per-isolate observation of a version counter. Never lowers it. */
function rememberObservedVersion(cacheKey: string, version: number): void {
  const known = versionHighWater.get(cacheKey)
  if (known !== undefined && known >= version) return
  versionHighWater.delete(cacheKey)
  versionHighWater.set(cacheKey, version)
  while (versionHighWater.size > VERSION_HIGH_WATER_MAX_ENTRIES) {
    const oldest = versionHighWater.keys().next().value as string | undefined
    if (oldest === undefined) break
    versionHighWater.delete(oldest)
  }
}

function observedVersion(cacheKey: string): number {
  return versionHighWater.get(cacheKey) ?? 1
}

/** Cache a version in the short-TTL L1, never below the isolate high-water. */
function writeVersionL1(cacheKey: string, version: number): void {
  const value = Math.max(version, observedVersion(cacheKey))
  memorySnapshotCache.setFrozen(cacheKey, value, VERSION_CACHE_TTL_SECONDS, 16)
}

function extractCasToken(record: { metadata?: unknown; metadatas?: unknown }): KvCasToken | undefined {
  for (const bag of [record.metadatas, record.metadata]) {
    if (!bag || typeof bag !== 'object') continue
    const cas = (bag as { cas?: unknown }).cas
    if (typeof cas === 'string' || typeof cas === 'number') return cas
  }
  return undefined
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`
  return String(err)
}

/**
 * A CAS rejection surfaces as an exception carrying `cause.reason =
 * 'notCompatible'` (Cloudflare KV); message matching is the fallback for
 * bindings that only surface text.
 */
function isCasConflictError(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause
  if (cause && typeof cause === 'object') {
    const bag = cause as { reason?: unknown; name?: unknown }
    const reason = String(bag.reason ?? bag.name ?? '')
    if (/notcompatible/i.test(reason)) return true
  }
  return /compare[- ]and[- ]swap|notCompatible|\bcas\b/i.test(errorMessage(err))
}

/** Errors that mean "this binding does not implement the cas option". */
function isCasUnsupportedError(err: unknown): boolean {
  if (isCasConflictError(err)) return false
  return /not of type|could not be converted|unsupported|no such propert|unknown propert|invalid (option|argument|input|value)/i.test(
    errorMessage(err)
  )
}

/**
 * Authoritative version read for the WRITE path.
 *
 * Deliberately bypasses the 10s L1: an increment must never be computed from a
 * cached counter. `getWithMetadata` supplies the cas token when the binding
 * exposes one; a null-object/legacy binding that answers with a null value
 * (see test-utils/mock-env.ts) falls back to `get` so the counter can still
 * never regress to 1.
 */
async function readVersionRecord(kv: KVNamespace, key: string): Promise<VersionRecord> {
  const binding = kv as unknown as CasAwareKvBinding
  if (typeof binding.getWithMetadata === 'function' && !casRejectedBindings.has(binding)) {
    const record = await binding.getWithMetadata(key)
    if (record && typeof record.value === 'string') {
      return { version: toVersionNumber(record.value), cas: extractCasToken(record) }
    }
    if (record !== undefined && record !== null) {
      const fallback = await binding.get(key)
      return { version: toVersionNumber(fallback) }
    }
  }
  return { version: toVersionNumber(await binding.get(key)) }
}

/**
 * Read-path wrapper around {@link readVersionRecord}: a KV *exception* is a
 * degraded read, never a failed request for content that D1 can still serve.
 *
 * The fallback is this isolate's high-water (`observedVersion`), NOT the default
 * `1`. Returning 1 on failure would make the version go **backwards** for the
 * duration of the outage: readers would re-request `v1:…` snapshot keys that a
 * peer isolate already invalidated, re-cache the stale payload, and undo the
 * purge — the exact resurrection this counter exists to prevent. Falling back to
 * the highest version ever observed here can only be too *fresh* (a needless D1
 * regeneration, self-healing on the next read), never too stale.
 *
 * Deliberately does NOT populate the 10s L1 with the fallback: an outage must
 * not become a 10s window where every request is blind to a bump that lands
 * mid-flight. The next request re-probes KV.
 *
 * Only the READ path degrades here. `incrementVersion` still calls the raw
 * `readVersionRecord` (see its loop) because a bump whose baseline could not be
 * read must fail loudly rather than guess — invalidateByTags turns that into
 * `failedKeys`, which withholds the purge certification.
 */
async function readCurrentVersionRecord(
  kv: KVNamespace,
  key: string,
  cacheKey: string,
  known: number
): Promise<VersionRecord> {
  try {
    return await readVersionRecord(kv, key)
  } catch (err) {
    incrementMetric('cache_version_read_failed_total', { fallback: 'isolate_high_water' })
    logger.warn('kv_version_read_failed', {
      key,
      error: errorMessage(err),
      fallback_version: known,
      detail: 'KV version counter unreadable; serving this isolate high-water so the version cannot regress',
    })
    return { version: known, degraded: true }
  }
}


export const kvService = {
  __resetInMemorySnapshotCacheForTests() {
    memorySnapshotCache.clear()
    inFlightKVReads.clear()
    inFlightVersionReads.clear()
    inFlightGetOrSet.clear()
    versionHighWater.clear()
  },

  /** Test/observability hook: isolate high-water for a scope (MAIN parity). */
  __getVersionHighWaterForTests(collectionSlug: string, locale: string, tenantScope?: string) {
    return versionHighWater.get(versionCacheKey(collectionSlug, locale, tenantScope)) ?? null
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
    const known = observedVersion(cacheKey)
    const cached = memorySnapshotCache.getFrozen(cacheKey)
    if (typeof cached === 'number' && Number.isInteger(cached) && cached >= 1) {
      if (cached >= known) return cached
      // Stale L1 below what this isolate already knows: correct it, don't serve it.
      writeVersionL1(cacheKey, cached)
      return known
    }
    // R8 P1#9 fork delta: coalesce concurrent cold reads (fork perf
    // contract kept from the pre-transplant implementation).
    const versionK = versionKey(collectionSlug, locale, tenantScope)
    let recordPromise = inFlightVersionReads.get(versionK)
    if (!recordPromise) {
      recordPromise = readCurrentVersionRecord(kv, versionK, cacheKey, known).finally(() => {
        inFlightVersionReads.delete(versionK)
      })
      inFlightVersionReads.set(versionK, recordPromise)
    }
    const record = await recordPromise
    const version = Math.max(record.version, known)
    if (record.degraded) {
      // Do NOT cache a value that was never read. Writing the L1 here would turn a
      // transient read error into a guaranteed 10s window in which a bump by a peer
      // isolate is invisible even after KV recovers (re-serving `v{known}` keys that
      // are already invalidated), and it would mute the degradation signal for every
      // request in that window. Re-probe instead; the cost is one failed KV read.
      return version
    }
    rememberObservedVersion(cacheKey, version)
    writeVersionL1(cacheKey, version)
    return version
  },

  /**
   * Increment the version counter for a collection + locale combination.
   *
   * This invalidates all snapshots associated with this collection/locale by
   * making their versioned keys stale. The next read will request a higher version.
   *
   * Monotonic by construction (DEFECT 1): the next value is computed from a
   * fresh authoritative KV read (never the L1) clamped up to the isolate
   * high-water mark, and the write is issued with KV compare-and-swap when the
   * binding exposes a cas token, retried up to
   * {@link VERSION_INCREMENT_MAX_ATTEMPTS} times on conflict, pausing
   * {@link VERSION_INCREMENT_RETRY_DELAYS_MS} between attempts so a retry does
   * not re-use the same one-write-per-second KV window. A peer isolate
   * holding a stale L1 therefore cannot publish a lower counter and resurrect
   * invalidated snapshot keys; worst case it loses the CAS race, re-reads, and
   * bumps higher.
   *
   * Residual risk (documented): KV has no atomic increment. If a binding cannot
   * do CAS, two isolates reading the same fresh value can still both write
   * `n+1` — the counter does not regress, but one invalidation collapses into
   * the other. Reads are eventually consistent, so a bump by a peer may not be
   * visible here immediately even with CAS.
   *
   * @param kv - KV namespace binding
   * @param collectionSlug - Collection slug
   * @param locale - Locale code
   * @param tenantScope - Optional tenant scope key (tenantId) for key prefixing
   * @returns The new version number after increment
   */
  async incrementVersion(
    kv: KVNamespace,
    collectionSlug: string,
    locale: string,
    tenantScope?: string,
    options?: { retryDelaysMs?: readonly number[] }
  ): Promise<number> {
    const delays = options?.retryDelaysMs ?? VERSION_INCREMENT_RETRY_DELAYS_MS
    const cacheKey = versionCacheKey(collectionSlug, locale, tenantScope)
    const key = versionKey(collectionSlug, locale, tenantScope)
    const binding = kv as unknown as CasAwareKvBinding
    let lastError: unknown

    for (let attempt = 1; attempt <= VERSION_INCREMENT_MAX_ATTEMPTS; attempt++) {
      const record = await readVersionRecord(kv, key)
      // Guard holds even when the KV read itself is stale (eventual
      // consistency) or L1-cached: next is always above anything seen here.
      const baseline = Math.max(record.version, observedVersion(cacheKey))
      const newVersion = baseline + 1
      rememberObservedVersion(cacheKey, baseline)

      // Last attempt is the documented-safe fallback: no CAS option at all.
      const useCas = attempt < VERSION_INCREMENT_MAX_ATTEMPTS && record.cas !== undefined
      try {
        if (useCas) {
          await binding.put(key, newVersion.toString(), { cas: record.cas })
        } else {
          await binding.put(key, newVersion.toString())
        }
        // Store the new version number (no TTL — version counters persist
        // indefinitely). This is intentional: versioning IS the invalidation
        // mechanism (readers always request the current version, so stale
        // versioned snapshot keys age out via their own TTLs). Expiring a
        // version key would reset it to 1 and resurrect stale snapshots —
        // worse than the few bytes of counter storage.
        rememberObservedVersion(cacheKey, newVersion)
        writeVersionL1(cacheKey, newVersion)
        return newVersion
      } catch (err) {
        lastError = err
        const message = errorMessage(err)
        if (useCas && isCasUnsupportedError(err)) {
          // Binding/runtime does not implement the cas option: stop trying it.
          casRejectedBindings.add(binding)
          incrementMetric('cache_version_increment_retries_total', { reason: 'cas_unsupported' })
          continue
        }
        incrementMetric('cache_version_increment_retries_total', {
          reason: useCas ? 'cas_conflict' : 'kv_put_failed',
        })
        logger.warn('cache_version_increment_retry', {
          tuple: key,
          attempt,
          error: message,
        })
        // A same-key throttle or CAS loss needs a real window before the next
        // write; the cas-unsupported branch above intentionally does not wait,
        // because it is capability discovery and the plain put always follows.
        if (attempt < VERSION_INCREMENT_MAX_ATTEMPTS) {
          await sleepMs(retryDelayMs(delays, attempt - 1))
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  },

  /**
   * Generate a versioned key for a snapshot.
   *
   * Versioned keys follow the pattern: `v{version}:{baseKey}` (single-tenant)
   * or `{tenantScope}:v{version}:{baseKey}` (multi-tenant)
   *
   * @param baseKey - Base snapshot key (e.g., 'snapshot:articles:en:list')
   * @param version - Version number
   * @param tenantScope - Optional tenant scope key (tenantId) for key prefixing
   * @returns Versioned key (e.g., 'v1:snapshot:articles:en:list' or 'acme:v1:snapshot:articles:en:list')
   */
  getVersionedKey(baseKey: string, version: number, tenantScope?: string): string {
    return tenantScope ? `${tenantScope}:v${version}:${baseKey}` : `v${version}:${baseKey}`
  },

  async getSnapshot(
    kv: KVNamespace,
    key: string,
    tracker?: CacheMetadataTracker,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<unknown | null> {
    // R14 P1-21 (MAIN parity): an over-long key can never be read back;
    // treat as absent instead of letting the KV client throw a 500.
    if (!isKeyWithinLimit(key, 'get')) return null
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

    // Placeholder init: the finally below identity-compares against this
      // binding; assignment completes before any await settles it.
      let readPromise: Promise<unknown | null> = Promise.resolve(null)
      readPromise = (async () => {
      try {
        incrementMetric('cache_misses_total', { layer: 'memory' })
        // R14 P1-21 (MAIN parity): KV read failure degrades to a miss so the
        // caller regenerates from D1 instead of 500ing the public route.
        let value: string | null
        try {
          value = await kv.get(key)
        } catch (err) {
          incrementMetric('cache_misses_total', { layer: 'kv', reason: 'read_failed' })
          logger.warn('kv_snapshot_read_failed', {
            key,
            error: errorMessage(err),
            detail: 'KV read failed; treated as a miss so the caller regenerates from D1',
          })
          return null
        }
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
          // R16 P20 (MAIN parity): re-arm only the remaining dynamic TTL.
          const generatedAtRaw =
            typeof parsed === 'object' && parsed !== null
              ? (parsed as { generatedAt?: unknown }).generatedAt
              : undefined
          const generatedMs = typeof generatedAtRaw === 'string' ? Date.parse(generatedAtRaw) : NaN
          const ageSec = Number.isFinite(generatedMs) ? Math.max(0, (Date.now() - generatedMs) / 1000) : 0
          const l1TTL =
            typeof embedded === 'number' && Number.isFinite(embedded)
              ? memoryTtlForSnapshot(namespace, embedded - ageSec)
              : ceiling
          writeFrozenMemorySnapshot(key, parsed, l1TTL, value.length * 2)
          return parsed
        } catch {
          logger.error('snapshot_json_parse_failed', { key })
          return null
        }
      } finally {
        // R27 P3: identity-guarded cleanup — a successor read that replaced
        // this entry must not be dropped by this promise's finally.
        if (inFlightKVReads.get(key) === readPromise) inFlightKVReads.delete(key)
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
    // R14 P1-21 (MAIN parity): over-long keys degrade to "not cached".
    // R27 P3: guard BEFORE dropping in-flight tracking — a no-op put must
    // not evict a live successor read's dedupe entry.
    if (!isKeyWithinLimit(key, 'put')) return
    inFlightKVReads.delete(key)
    inFlightGetOrSet.delete(key)
    // R28 P3 (A63): NaN ttl poisoned the clamp.
    const boundedTTL = Math.max(60, Math.min(Number.isFinite(ttl) ? ttl : 3600, 3600))
    const serialized = JSON.stringify(data)
    // L1 first: KV write throttling must not leave the isolate empty-handed
    // (every next request would regenerate from D1 and retry the put).
    // R16 P19 (MAIN parity): L1 TTL follows the caller's dynamic TTL below
    // the namespace ceiling — a 120s transition payload must not sit in
    // isolate L1 for the full 300s ceiling after KV expires it.
    writeFrozenMemorySnapshot(key, data, memoryTtlForSnapshot(namespace, ttl), serialized.length * 2)
    // Best-effort persist: a KV failure must not fail a generated response.
    try {
      await kv.put(key, serialized, { expirationTtl: boundedTTL })
    } catch (err) {
      logger.warn('kv_snapshot_write_failed', { key, error: errorMessage(err) })
    }
  },

  async deleteSnapshot(kv: KVNamespace, key: string): Promise<void> {
    // R27 P3: a KV delete failure must never fail the caller (destroy
    // paths) or strand L1/in-flight state — degrade to logged no-op and
    // clear local state in finally.
    // R28 P3 (A58): over-long keys degrade to a logged no-op.
    // R29 P3 (A34): clear local state explicitly — early return bypassed
    // the finally below.
    if (!isKeyWithinLimit(key, 'delete')) {
      inFlightKVReads.delete(key)
      inFlightGetOrSet.delete(key)
      memorySnapshotCache.delete(key)
      return
    }
    try {
      await kv.delete(key)
    } catch (err) {
      logger.warn('kv_snapshot_delete_failed', { key, error: errorMessage(err) })
    } finally {
      inFlightKVReads.delete(key)
      inFlightGetOrSet.delete(key)
      memorySnapshotCache.delete(key)
    }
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

    let promise: Promise<T | null> = Promise.resolve(null)
    promise = (async () => {
      try {
        const fresh = await factory()
        if (fresh === null || fresh === undefined) {
          return null
        }
        await this.putSnapshot(kv, key, fresh, ttl, namespace)
        return fresh
      } finally {
        // R27 P3: identity-guarded cleanup (successor-safe).
        if (inFlightGetOrSet.get(key) === promise) inFlightGetOrSet.delete(key)
      }
    })()

    inFlightGetOrSet.set(key, promise)
    return promise
  },
}
