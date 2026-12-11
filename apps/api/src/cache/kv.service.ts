import type { CacheMetadataTracker } from '@/cache/cache-metadata'
import { CACHE_NAMESPACE, getMemoryTTL, type CacheNamespace } from '@/cache/cache-config'
import { LRUMemoryCache } from '@/cache/memory-cache'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

const MEMORY_CACHE_MAX_BYTES = 8 * 1024 * 1024 // 8 MB: well clear of the 128 MB isolate limit

const memorySnapshotCache = new LRUMemoryCache({ maxSizeBytes: MEMORY_CACHE_MAX_BYTES })

/** Short-TTL L1 for collection/locale version counters (avoids a KV read per request). */
const VERSION_CACHE_TTL_SECONDS = 10

/** Cloudflare KV refuses keys longer than this. */
export const MAX_KV_KEY_BYTES = 512

/**
 * Cloudflare KV's documented bounds for `expirationTtl` ("the minimum value is
 * 60"; expiration targets under 60s into the future are not supported by either
 * expiration method). `putSnapshot` clamps to these because a sub-60 value is a
 * rejected write, not a short cache — see the note on `boundedTTL`.
 */
export const KV_MIN_EXPIRATION_TTL_SECONDS = 60
export const KV_MAX_EXPIRATION_TTL_SECONDS = 3600

/**
 * Floor for the in-isolate L1 mirror of a snapshot.
 *
 * Deliberately mirrors `computeBoundedTTL`'s `hardMinTTL = 5`
 * (scheduling/ttl.service.ts) rather than KV's 60s platform minimum: the L1 is
 * ours to expire whenever we like, so a caller that asked for a short TTL (an
 * imminent publish/unpublish) must not be pinned to 60s *inside the isolate* on
 * top of the KV floor it cannot avoid.
 */
const MEMORY_SNAPSHOT_TTL_MIN_SECONDS = 5

/**
 * Decide whether a key can be sent to the KV API at all. Snapshot keys embed
 * caller-visible strings (collection slug, idOrSlug, locale), so the limit is
 * reachable through ordinary published content rather than only through abuse.
 * Returning false means "treat as absent": a key that cannot be written cannot be
 * read, so both paths must agree or a long key would miss forever while logging a
 * false "cache unavailable" signal.
 */
const keyEncoder = new TextEncoder()

function isKeyWithinLimit(key: string, op: 'get' | 'put'): boolean {
  // Byte length, not character count: the limit is on the UTF-8 encoded key.
  // Fast path: ≤128 chars encodes to ≤512 UTF-8 bytes, no encoder needed.
  if (key.length <= 128 || keyEncoder.encode(key).length <= MAX_KV_KEY_BYTES) return true
  logger.warn('kv_key_exceeds_api_limit', { op, length: key.length, limit: MAX_KV_KEY_BYTES })
  incrementMetric('kv_key_too_long_total', { op })
  return false
}

/**
 * Per-isolate high-water mark for version counters.
 *
 * The KV version counter has no atomic increment: readers cache it in a 10s L1
 * and writers used to `put(current + 1)` from whatever they had cached, so a
 * stale isolate could publish `v6` on top of KV's `v7` and RESURRECT the
 * invalidated `v6:` snapshot keys (stale public reads forever). This map holds
 * the highest version this isolate has ever observed or written; every read is
 * clamped up to it and every write is computed as `max(kv, highWater) + 1`, so
 * a value derived from a stale L1 read can never be written back.
 *
 * Bounded LRU (insertion order) so a slug/locale flood cannot grow it forever;
 * eviction only loses the local guard, CAS still covers the cross-isolate case.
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

function versionCacheKey(collectionSlug: string, locale: string, tenantScope?: string): string {
  return tenantScope
    ? `__ver:${tenantScope}:${collectionSlug}:${locale}`
    : `__ver:global:${collectionSlug}:${locale}`
}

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

function writeFrozenMemorySnapshot(
  key: string,
  value: unknown,
  ttlSeconds: number,
  sizeBytes: number
): void {
  memorySnapshotCache.setFrozen(key, value, ttlSeconds, sizeBytes)
}

/**
 * L1 lifetime for a snapshot write.
 *
 * `getMemoryTTL(namespace)` is a CEILING, not the answer: the caller's dynamic
 * TTL (computeDynamicTTL → computeBoundedTTL) can legitimately ask for far less
 * than 60s when a publish/unpublish transition is imminent, and holding that
 * payload in-process for the full namespace TTL is exactly the staleness the
 * scheduling layer tried to avoid. The KV write still cannot go below
 * {@link KV_MIN_EXPIRATION_TTL_SECONDS} — that is a platform limit, not a policy
 * choice — but the L1 has no such excuse, so it expires with the caller.
 */
function memoryTtlForSnapshot(namespace: CacheNamespace, requestedTTL: number): number {
  const ceiling = getMemoryTTL(namespace)
  if (!Number.isFinite(requestedTTL)) return ceiling
  return Math.min(ceiling, Math.max(MEMORY_SNAPSHOT_TTL_MIN_SECONDS, Math.floor(requestedTTL)))
}

function readMemorySnapshot(key: string): unknown | null {
  return memorySnapshotCache.getFrozen(key)
}

/**
 * KV Service — Handles versioned snapshot storage in Cloudflare KV.
 *
 * This service provides an abstraction layer over KV for storing and invalidating
 * content snapshots. It uses a versioned key scheme to enable cache invalidation
 * without physically deleting keys — incrementing the version makes old keys stale.
 *
 * Key scheme:
 * - Base keys: `snapshot:{collectionSlug}:{locale}:list` and `snapshot:{collectionSlug}:{locale}:entry:{entrySlug}`
 * - Versioned keys: `v{version}:{baseKey}` — version increments on invalidation
 * - Version metadata: `version:{collectionSlug}:{locale}` stores current version counter
 *
 * Example flow:
 * 1. Store snapshot with key `v1:snapshot:articles:en:list`
 * 2. On invalidation, increment version for `articles:en` to 2
 * 3. Next read requests `v2:snapshot:articles:en:list` (old v1 key is now stale)
 * 4. KV eventually expires stale keys based on TTL
 */

/**
 * KV service interface for snapshot storage operations.
 */
export const kvService = {
  __resetInMemorySnapshotCacheForTests() {
    memorySnapshotCache.clear()
    versionHighWater.clear()
  },

  /** Test/observability hook: the isolate's monotonic high-water for a scope. */
  __getVersionHighWaterForTests(collectionSlug: string, locale: string, tenantScope?: string) {
    return versionHighWater.get(versionCacheKey(collectionSlug, locale, tenantScope)) ?? null
  },

  getMemoryCacheStats() {
    return memorySnapshotCache.stats()
  },

  /**
   * Get the current version number for a collection + locale combination.
   *
   * If no version exists yet, returns 1 (the initial version).
   *
   * Serves the 10s L1 for hot-path reads, but the answer is clamped to this
   * isolate's high-water mark: after an increment the cached lower value can
   * never be handed back to a reader (which would re-request an already
   * invalidated `v{n}:` key and re-cache it).
   *
   * KV FAILURE CONTRACT: an exception from the version read resolves to this
   * isolate's high-water (`observedVersion`, never a regression to 1) and emits
   * `cache_version_read_failed_total` + a `kv_version_read_failed` warn. A KV
   * outage therefore costs a cache miss, never a 500.
   *
   * @param kv - KV namespace binding
   * @param collectionSlug - Collection slug
   * @param locale - Locale code
   * @param tenantScope - Optional tenant scope key (tenantId) for key prefixing
   * @returns Current version number (defaults to 1)
   */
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
    const record = await readCurrentVersionRecord(
      kv,
      versionKey(collectionSlug, locale, tenantScope),
      cacheKey,
      known
    )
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

  /**
   * Retrieve a snapshot from KV and parse it as JSON.
   *
   * KV FAILURE CONTRACT: an exception from `kv.get` is reported as a MISS
   * (`null`) with `cache_misses_total{layer="kv",reason="read_failed"}` plus a
   * `kv_snapshot_read_failed` warn. This is the read-side of the rule the write
   * path already states about itself below `isKeyWithinLimit` and above
   * `putSnapshot`'s TTL clamp: an unreachable KV must degrade to "not cached",
   * never to a failed request for content D1 can still generate. Without it every
   * public content route (public.service.ts getCurrentVersion/getSnapshot →
   * public.controller.ts → app.ts onError) answers 500 during a KV outage.
   *
   * @param kv - KV namespace binding
   * @param key - Versioned or unversioned key
   * @returns Parsed JSON data, or null if not found (or unreadable)
   */
  async getSnapshot(
    kv: KVNamespace,
    key: string,
    tracker?: CacheMetadataTracker,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<unknown | null> {
    if (!isKeyWithinLimit(key, 'get')) return null
    const inMemoryValue = readMemorySnapshot(key)
    if (inMemoryValue !== null) {
      incrementMetric('cache_hits_total', { layer: 'memory' })
      tracker?.recordHit('memory')
      return inMemoryValue
    }
    incrementMetric('cache_misses_total', { layer: 'memory' })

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
    incrementMetric('cache_hits_total', { layer: 'kv' })
    tracker?.recordHit('kv')

    try {
      const parsed = JSON.parse(value)
      // L1 TTL honors the snapshot's embedded dynamicTTL (capped to the next
      // scheduled transition at put time): writing the full ceiling here
      // pinned a snapshot in-isolate past its intended freshness.
      const embedded =
        typeof parsed === 'object' && parsed !== null
          ? (parsed as { cache?: { dynamicTTL?: unknown } }).cache?.dynamicTTL
          : undefined
      const l1TTL =
        typeof embedded === 'number' && Number.isFinite(embedded)
          ? memoryTtlForSnapshot(namespace, embedded)
          : getMemoryTTL(namespace)
      // Single stringify for size accounting: reuse the KV payload length
      // instead of re-serializing inside the LRU cache.
      writeFrozenMemorySnapshot(key, parsed, l1TTL, value.length * 2)
      return parsed
    } catch {
      logger.error('snapshot_json_parse_failed', { key })
      return null
    }
  },

  /**
   * Store a snapshot in KV with an optional TTL.
   *
   * Snapshots are serialized as JSON and stored with a TTL.
   * Stale snapshots (old versions) will expire naturally based on their TTL.
   *
   * The TTL should be computed dynamically based on pending publish/unpublish transitions
   * to ensure the cache expires before content changes. Use computeDynamicTTL from
   * @/scheduling/ttl.service to compute the appropriate TTL.
   *
   * @param kv - KV namespace binding
   * @param key - Versioned or unversioned key
   * @param data - Snapshot data to serialize
   * @param ttl - Time-to-live in seconds (should be computed dynamically)
   */
  async putSnapshot(
    kv: KVNamespace,
    key: string,
    data: unknown,
    ttl: number,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT
  ): Promise<void> {
    // Cloudflare refuses keys over 512 bytes. Snapshot keys embed the collection
    // slug and the caller's idOrSlug, so an unusual-but-legal long slug produces a
    // key the API will reject; that must degrade to "not cached", never to a failed
    // request for content that was already generated.
    if (!isKeyWithinLimit(key, 'put')) return
    // Clamp to the bounds KV ACCEPTS. The 60s floor is not this project's
    // anti-thrash policy — `expirationTtl` has a documented Cloudflare minimum of
    // 60 and sub-60 targets are simply rejected — so a caller's short dynamic TTL
    // (computeBoundedTTL's hardMinTTL = 5 carve-out for an imminent transition)
    // can never survive into KV no matter what this layer does. What the layer CAN
    // do is stop the in-isolate L1 from adding its own 60s pin on top: see
    // memoryTtlForSnapshot.
    const boundedTTL = Math.max(
      KV_MIN_EXPIRATION_TTL_SECONDS,
      Math.min(ttl, KV_MAX_EXPIRATION_TTL_SECONDS)
    )
    // Stringify once: the same payload serves KV and LRU size accounting.
    const serialized = JSON.stringify(data)
    // L1 first: KV's 1-write/s/key throttle rejects bursts, and previously
    // the throw left L1 empty so every subsequent request regenerated from
    // D1 and retried the put. The versioned key + TTL bound any staleness.
    writeFrozenMemorySnapshot(
      key,
      data,
      memoryTtlForSnapshot(namespace, ttl),
      serialized.length * 2
    )
    await kv.put(key, serialized, { expirationTtl: boundedTTL })
  },

  /**
   * Delete a snapshot from KV.
   *
   * Note: This is rarely needed since versioned invalidation makes keys stale
   * without deletion. Use this for hard cleanup scenarios only.
   *
   * @param kv - KV namespace binding
   * @param key - Versioned or unversioned key
   */
  async deleteSnapshot(kv: KVNamespace, key: string): Promise<void> {
    await kv.delete(key)
    memorySnapshotCache.delete(key)
  },

  /**
   * Get a value from cache or compute it using the factory function.
   *
   * This is a cache-aside helper that checks the cache first, and if not found,
   * calls the factory function to compute the value, stores it in cache, and returns it.
   *
   * @param kv - KV namespace binding
   * @param key - Cache key
   * @param factory - Async function to compute the value if not cached
   * @param ttl - Time-to-live in seconds
   * @param namespace - Cache namespace for memory cache TTL
   * @param tracker - Optional cache metadata tracker
   * @returns The cached or computed value, or null if factory returns null
   */
  async getOrSet<T>(
    kv: KVNamespace,
    key: string,
    factory: () => Promise<T | null>,
    ttl: number,
    namespace: CacheNamespace = CACHE_NAMESPACE.CONTENT,
    tracker?: CacheMetadataTracker
  ): Promise<T | null> {
    const cached = await this.getSnapshot(kv, key, tracker, namespace)
    if (cached !== null) {
      return cached as T
    }

    const fresh = await factory()
    if (fresh === null || fresh === undefined) {
      return null
    }

    await this.putSnapshot(kv, key, fresh, ttl, namespace)
    return fresh
  },
}
