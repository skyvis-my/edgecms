import { scheduleDeferredWork } from '@/commands/deferred-work'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

type RateLimitBucket = {
  count: number
  resetAt: number
  /** Wall time of the last real distributed reconciliation (KV read) for this key. */
  syncedAt?: number
  /** Wall time of the last ATTEMPTED KV write (coalescing throttle, ≤1/s/key). */
  lastWriteAt?: number
}

const buckets = new Map<string, RateLimitBucket>()
const MAX_BUCKETS = 5000
const PRUNE_TARGET_SIZE = 4000
const KV_RATE_LIMIT_PREFIX = 'rate-limit:'

/**
 * Cloudflare KV enforces roughly one write per second per key. Persisted
 * increments are coalesced to that cadence; the local bucket keeps counting
 * every decision so enforcement never waits on a write.
 */
const KV_WRITE_MIN_INTERVAL_MS = 1000
/** Bounded read-merge-CAS attempts for one coalesced persist before giving up. */
const MAX_CAS_ATTEMPTS = 3
/** Auth-sensitive keys degrade to a tighter in-isolate ceiling, not the full one. */
const DEGRADED_LIMIT_DIVISOR = 2

type RateLimitResult = { allowed: boolean; remaining: number; resetAt: number }
export type RateLimitFailureMode = 'open' | 'bounded'
export type RateLimitPolicy = {
  windowMs: number
  limit: number
  /**
   * Distributed-backend failure policy. 'bounded' = fall back to a deliberately
   * tighter in-memory limit and log/emit a metric (auth-sensitive surfaces);
   * absent/'open' = keep the full limit in memory so an outage cannot take the
   * API down for generic traffic.
   */
  failureMode?: RateLimitFailureMode
}
const DEFAULT_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 120 }
const AUTH_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 30, failureMode: 'bounded' }
const ADMIN_MUTATION_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 60 }
const AI_COMMAND_POLICY: RateLimitPolicy = {
  windowMs: 60_000,
  limit: 20,
  failureMode: 'bounded',
}
const MCP_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 20, failureMode: 'bounded' }
const PUBLIC_READ_POLICY: RateLimitPolicy = { windowMs: 60_000, limit: 300 }
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * Fallback classification when a caller does not pass the policy's
 * failureMode: keys whose normalized path (final segment) targets auth, CSRF,
 * MCP, or admin AI surfaces are treated as auth-sensitive.
 */
const SENSITIVE_KEY_PATTERN =
  /:[A-Z]+:\/api\/(?:auth|csrf|mcp)$|:[A-Z]+:.*\/admin\/(?:ai|mcp)$/

function isSensitiveRateLimitKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key)
}

function rateLimitKeyPath(key: string): string {
  const match = /:[A-Z]+:(.*)$/.exec(key)
  return match?.[1] ?? key
}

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

export function getRateLimitPolicy(pathname: string, method: string): RateLimitPolicy {
  const normalizedMethod = method.toUpperCase()
  if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) {
    return AUTH_POLICY
  }
  if (pathname === '/api/csrf') {
    return AUTH_POLICY
  }
  if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) {
    return MCP_POLICY
  }
  if (
    pathname === '/api/admin/ai/command' ||
    pathname === '/api/admin/ai/workflow' ||
    pathname.endsWith('/admin/ai/command') ||
    pathname.endsWith('/admin/ai/workflow')
  ) {
    return AI_COMMAND_POLICY
  }
  if (
    !SAFE_METHODS.has(normalizedMethod) &&
    (pathname.startsWith('/api/admin/') || pathname.includes('/admin/'))
  ) {
    return ADMIN_MUTATION_POLICY
  }
  if (
    SAFE_METHODS.has(normalizedMethod) &&
    (pathname.startsWith('/api/public/') || pathname.includes('/public/'))
  ) {
    return PUBLIC_READ_POLICY
  }
  return DEFAULT_POLICY
}

/**
 * In-isolate limiter. Workers run a single-threaded event loop per isolate, so
 * this counter cannot be torn by interleaving coroutines mid-increment; it is
 * only unsafe ACROSS isolates, which is what the distributed path fixes.
 *
 * `cost` charges multiple units atomically (e.g. an MCP batch of N messages).
 * A charge that would exceed the limit is rejected WITHOUT consuming.
 */
export function consumeRateLimit(
  key: string,
  now = Date.now(),
  windowMs = 60_000,
  limit = 120,
  cost = 1
): RateLimitResult {
  enforceBucketLimit(now)
  const bucket = buckets.get(key)
  if (!bucket || now >= bucket.resetAt) {
    const allowed = cost <= limit
    buckets.set(key, { count: allowed ? cost : limit, resetAt: now + windowMs })
    return {
      allowed,
      remaining: Math.max(0, limit - cost),
      resetAt: now + windowMs,
    }
  }

  if (bucket.count + cost > limit) {
    return { allowed: false, remaining: 0, resetAt: bucket.resetAt }
  }

  bucket.count += cost
  return { allowed: true, remaining: Math.max(0, limit - bucket.count), resetAt: bucket.resetAt }
}

/**
 * Distributed counter state as persisted in KV. `casUsable` reflects whether
 * this KV binding supports compare-and-swap tokens (the Workers runtime does;
 * minimal test fakes may not).
 */
type CounterSnapshot = { count: number; resetAt: number }
type CounterRead = {
  entry: CounterSnapshot | null
  cas: string | null | undefined
  casUsable: boolean
}

/**
 * Structural view of KVNamespace with the runtime's CAS support.
 * The installed @cloudflare/workers-types does not type `cas` yet, but the
 * Workers runtime (and Miniflare) accept a `cas` token on put and return one
 * on getWithMetadata; a cas put resolves to false on conflict.
 */
type CasPutOptions = { expirationTtl?: number; cas?: string | null }
type CasCapableKV = {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: CasPutOptions): Promise<boolean | void>
  getWithMetadata?(key: string): Promise<{ value: string | null; cas?: string | null }>
}

type KeyLockEntry = { chain: Promise<void>; done: boolean }
const keyLocks = new Map<string, KeyLockEntry>()

/**
 * Serializes read-decide sequences for one KV key inside this isolate.
 * Interleaving in Workers happens at await points; without this, N coroutines
 * in the SAME isolate all read the same counter value and all write +1.
 */
function withKeyLock<T>(lockKey: string, run: () => Promise<T>): Promise<T> {
  if (keyLocks.size > MAX_BUCKETS) {
    for (const [existingKey, entry] of keyLocks) {
      if (entry.done) {
        keyLocks.delete(existingKey)
      }
    }
  }
  const previous = keyLocks.get(lockKey)?.chain ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const chain = previous.then(() => held)
  const entry: KeyLockEntry = { chain, done: false }
  keyLocks.set(lockKey, entry)
  return previous
    .catch(() => undefined)
    .then(async () => {
      try {
        return await run()
      } finally {
        release()
        entry.done = true
        if (keyLocks.get(lockKey) === entry) {
          keyLocks.delete(lockKey)
        }
      }
    })
}

function parseCounter(raw: string | null): CounterSnapshot | null {
  if (!raw) {
    return null
  }
  try {
    const parsed = JSON.parse(raw) as { count?: unknown; resetAt?: unknown }
    if (typeof parsed.count !== 'number' || typeof parsed.resetAt !== 'number') {
      return null
    }
    if (!Number.isFinite(parsed.count) || !Number.isFinite(parsed.resetAt)) {
      return null
    }
    return { count: Math.max(0, Math.floor(parsed.count)), resetAt: parsed.resetAt }
  } catch {
    return null
  }
}

async function readCounter(
  kv: CasCapableKV,
  kvKey: string,
  casUsable: boolean
): Promise<CounterRead> {
  if (casUsable && typeof kv.getWithMetadata === 'function') {
    const res = await kv.getWithMetadata(kvKey)
    return {
      entry: parseCounter(res?.value ?? null),
      cas: res?.cas,
      casUsable: typeof res?.cas !== 'undefined',
    }
  }
  const raw = await kv.get(kvKey)
  return { entry: parseCounter(raw), cas: undefined, casUsable: false }
}

/**
 * Coalesced, monotonic persist. The written count is always
 * max(planned, live-local, live-remote) for the SAME window and is guarded by
 * a CAS token, so a late write from a stale reader can never lower a higher
 * persisted count. Bounded retry; on non-convergence the local bucket still
 * enforces within this isolate and the next request's read re-merges state.
 */
async function persistMerged(
  kv: CasCapableKV,
  key: string,
  kvKey: string,
  plannedCount: number,
  plannedResetAt: number,
  plannedNow: number,
  casUsable: boolean,
  seed?: CounterRead
): Promise<void> {
  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
    try {
      const snapshot =
        attempt === 1 && seed !== undefined ? seed : await readCounter(kv, kvKey, casUsable)
      const bucket = buckets.get(key)
      const liveLocal =
        bucket && bucket.resetAt === plannedResetAt && Date.now() < bucket.resetAt
          ? bucket.count
          : 0
      const liveRemote =
        snapshot.entry && snapshot.entry.resetAt === plannedResetAt ? snapshot.entry.count : 0

      if (snapshot.entry && snapshot.entry.resetAt > plannedResetAt) {
        // Another isolate legitimately opened a newer window while we prepared;
        // writing our dead window would reset their count. Skip; our next
        // request will adopt that window via the blocking read.
        incrementMetric('rate_limit_window_conflict_total')
        return
      }

      const outCount = Math.max(plannedCount, liveLocal, liveRemote)
      const ttlSeconds = Math.max(1, Math.ceil((plannedResetAt - Date.now()) / 1000))
      const state = JSON.stringify({ count: outCount, resetAt: plannedResetAt })

      if (casUsable && snapshot.casUsable) {
        const ok = await kv.put(kvKey, state, { expirationTtl: ttlSeconds, cas: snapshot.cas })
        if (ok === false) {
          // Lost the race for this token: re-read the winning state and retry.
          incrementMetric('rate_limit_cas_conflict_total')
          continue
        }
      } else {
        // Backend without CAS support (test fakes, non-Workers runtimes).
        // Monotonicity then relies on the read-merge above inside the lock.
        await kv.put(kvKey, state, { expirationTtl: ttlSeconds })
      }

      const refreshed = buckets.get(key)
      if (refreshed && refreshed.resetAt === plannedResetAt) {
        // Never move the throttle timestamp backwards (a retried persist from an
        // earlier request must not re-arm writes inside the 1/s window).
        refreshed.lastWriteAt = Math.max(refreshed.lastWriteAt ?? plannedNow, plannedNow)
      } else {
        buckets.set(key, { count: outCount, resetAt: plannedResetAt, lastWriteAt: plannedNow })
      }
      return
    } catch (err) {
      lastError = err
    }
  }
  logger.warn('rate_limit_persist_not_converged', {
    path: rateLimitKeyPath(key),
    attempts: MAX_CAS_ATTEMPTS,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  })
  incrementMetric('rate_limit_persist_conflict_total', { outcome: 'not_converged' })
}

function degradeToMemory(
  key: string,
  now: number,
  windowMs: number,
  limit: number,
  cost: number,
  failureMode: RateLimitFailureMode,
  err: unknown
): RateLimitResult {
  const bounded = failureMode === 'bounded'
  const effectiveLimit = bounded
    ? Math.max(1, Math.floor(limit / DEGRADED_LIMIT_DIVISOR))
    : limit
  logger.warn('rate_limit_backend_degraded', {
    path: rateLimitKeyPath(key),
    mode: bounded ? 'bounded' : 'open',
    limit: effectiveLimit,
    error: err instanceof Error ? err.message : String(err),
  })
  incrementMetric('rate_limit_backend_degraded_total', { mode: bounded ? 'bounded' : 'open' })
  return consumeRateLimit(key, now, windowMs, effectiveLimit, cost)
}

export async function consumeRateLimitDistributed(
  key: string,
  options?: {
    kv?: KVNamespace
    now?: number
    windowMs?: number
    limit?: number
    /** Units to charge atomically (MCP batch = message count). Default 1. */
    cost?: number
    /** From the policy (getRateLimitPolicy); defaults to key-path inference when omitted. */
    failureMode?: RateLimitFailureMode
    /** Request/handler context carrying `waitUntil`: coalesced KV persists detach. */
    source?: unknown
    /**
     * Short-TTL L1 memory bucket: when a KV-synced bucket is younger than this
     * many ms AND its window is still live locally, decide from memory without
     * a blocking KV get. Intended for safe-method public paths (e.g.
     * CDN-cacheable GETs); unsafe methods keep full distributed limiting.
     * Increments made here are carried by the next reconciliation write, which
     * is monotonic, so unpersisted counts never lower the distributed ledger.
     */
    l1TtlMs?: number
  }
): Promise<RateLimitResult> {
  const now = options?.now ?? Date.now()
  const windowMs = options?.windowMs ?? 60_000
  const limit = options?.limit ?? 120
  const cost = Math.max(1, Math.floor(options?.cost ?? 1))
  const source = options?.source
  const l1TtlMs = options?.l1TtlMs
  const failureMode =
    options?.failureMode ?? (isSensitiveRateLimitKey(key) ? 'bounded' : 'open')

  const kv = options?.kv as unknown as CasCapableKV | undefined
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return consumeRateLimit(key, now, windowMs, limit, cost)
  }
  const casUsable = typeof kv.getWithMetadata === 'function'

  const kvKey = `${KV_RATE_LIMIT_PREFIX}${key}`
  const resetAtForNewWindow = now + windowMs

  const syncL1 = (count: number, bucketResetAt: number): void => {
    enforceBucketLimit(now)
    const previous = buckets.get(key)
    buckets.set(key, {
      count,
      resetAt: bucketResetAt,
      syncedAt: now,
      lastWriteAt: previous?.lastWriteAt,
    })
  }

  try {
    const decision = await withKeyLock(kvKey, async (): Promise<{
      result: RateLimitResult
      persist?: () => Promise<void>
    }> => {
      // L1 fast path: a recently KV-synced, still-live bucket decides without a
      // blocking KV get. syncedAt is intentionally NOT refreshed here, so the
      // bucket re-reconciles with the distributed ledger every l1TtlMs.
      if (l1TtlMs !== undefined && l1TtlMs > 0) {
        const local = buckets.get(key)
        if (
          local &&
          local.syncedAt !== undefined &&
          now < local.resetAt &&
          now - local.syncedAt < l1TtlMs
        ) {
          if (local.count + cost > limit) {
            return { result: { allowed: false, remaining: 0, resetAt: local.resetAt } }
          }
          local.count += cost
          const count = local.count
          const resetAt = local.resetAt
          // No KV write per request here (KV write ceiling); increments are
          // carried by the next reconciliation write. The one exception is the
          // boundary transition (count reaches the limit), which must reach
          // other isolates promptly, so it persists with a fresh read-merge.
          const persist =
            count >= limit
              ? () => persistMerged(kv, key, kvKey, count, resetAt, now, casUsable)
              : undefined
          return {
            result: { allowed: true, remaining: Math.max(0, limit - count), resetAt },
            persist,
          }
        }
      }

      // Blocking reconciliation read (token captured when CAS is supported).
      const snapshot = await readCounter(kv, kvKey, casUsable)
      const remote = snapshot.entry
      const local = buckets.get(key)
      const remoteLive = remote !== null && now < remote.resetAt
      const localLive = local !== undefined && now < local.resetAt

      let resetAt: number
      let base: number
      if (remoteLive && remote !== null) {
        resetAt = remote.resetAt
        base =
          localLive && local !== undefined && local.resetAt === resetAt
            ? Math.max(local.count, remote.count)
            : remote.count
      } else if (remote !== null) {
        // Persisted window exists and has expired: start a new window. This is
        // the only legitimate counter reset.
        resetAt = resetAtForNewWindow
        base = 0
      } else if (localLive && local !== undefined) {
        // KV read returned nothing while our local window is still live: cold
        // start or a stale read. Trust local; NEVER reset the count from a
        // null read.
        resetAt = local.resetAt
        base = local.count
      } else {
        resetAt = resetAtForNewWindow
        base = 0
      }

      const count = base + cost
      if (count > limit) {
        // Rejected charge does not consume; cache the reconciled base so the
        // next request in this isolate starts from the same ledger position.
        syncL1(base, resetAt)
        return { result: { allowed: false, remaining: 0, resetAt } }
      }

      syncL1(count, resetAt)
      const bucket = buckets.get(key)
      const boundary = count >= limit
      const throttleExpired =
        bucket?.lastWriteAt === undefined || now - bucket.lastWriteAt >= KV_WRITE_MIN_INTERVAL_MS
      if (!boundary && !throttleExpired) {
        // Inside the 1-write-per-second-per-key ceiling: this increment stays
        // local and rides the next coalesced persist.
        return {
          result: { allowed: true, remaining: Math.max(0, limit - count), resetAt },
        }
      }
      return {
        result: { allowed: true, remaining: Math.max(0, limit - count), resetAt },
        persist: () =>
          persistMerged(
            kv,
            key,
            kvKey,
            count,
            resetAt,
            now,
            casUsable,
            throttleExpired ? snapshot : undefined
          ),
      }
    })

    if (decision.persist) {
      const write = decision.persist()
      if (source !== undefined) {
        // Detached: the response is not delayed by persistence retries, and
        // scheduleDeferredWork catches/logs rejections.
        scheduleDeferredWork(source, write, 'rate-limit-persist')
      } else {
        await write
      }
    }
    return decision.result
  } catch (err) {
    // Backend unavailable: degrade per policy instead of silently failing open.
    return degradeToMemory(key, now, windowMs, limit, cost, failureMode, err)
  }
}

export function __resetRateLimitState() {
  buckets.clear()
  keyLocks.clear()
}

function normalizePathForRateLimit(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean)
  if (segments.length === 0) return '/'

  if (
    segments[0] === 'api' &&
    segments[1] === 'tenants' &&
    segments[3] === 'api' &&
    segments[4] === 'admin'
  ) {
    const resource = segments[5] ?? 'root'
    return `/api/tenants/:tenant/api/admin/${resource}`
  }

  if (segments[0] === 'api' && segments[1] === 'admin') {
    const resource = segments[2] ?? 'root'
    return `/api/admin/${resource}`
  }

  if (segments[0] === 'api') {
    return `/api/${segments[1] ?? 'root'}`
  }

  return `/${segments[0]}`
}
