import { resolveApiBasePath } from './api-base-path'

/**
 * Short-lived RBAC access-token manager for the admin SPA.
 *
 * The API mints stateless tokens (`GET /api/auth/access-token`) that let the
 * security guard skip session + membership D1 reads. This module:
 * - caches one token per tenant (plus a global token) with proactive refresh,
 * - deduplicates in-flight mints,
 * - never throws: token failures fall back to cookie-session requests.
 */

const REFRESH_MARGIN_MS = 60_000
const FALLBACK_TTL_MS = 9 * 60_000

type CachedToken = { token: string; expiresAtMs: number }

/**
 * Fencing epochs make cache invalidation authoritative over in-flight mints.
 * `clearAccessTokens()` advances the global epoch (sign-out) or a key's epoch
 * (tenant switch); a mint started under an older epoch resolves but its token
 * is dropped instead of written, so a pre-sign-out mint can never resurrect a
 * previous identity's bearer token in the same tab.
 */
type InflightEntry = {
  promise: Promise<string | null>
  epoch: number
  globalEpoch: number
}

const tokenCache = new Map<string, CachedToken>()
const inflight = new Map<string, InflightEntry>()
const keyEpochs = new Map<string, number>()
let globalEpoch = 0

function keyFor(tenantSlug: string | null): string {
  return tenantSlug ?? ''
}

function epochFor(key: string): number {
  return keyEpochs.get(key) ?? 0
}

function isCurrentGeneration(key: string, entry: InflightEntry): boolean {
  return entry.globalEpoch === globalEpoch && entry.epoch === epochFor(key)
}

/** Test-only reset for the module-level cache. */
export function __resetAccessTokenCacheForTests(): void {
  tokenCache.clear()
  inflight.clear()
  keyEpochs.clear()
  globalEpoch = 0
}

function parseExpiresAtMs(payload: unknown): number | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const data = (payload as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return undefined
  const expiresAt = (data as { expiresAt?: unknown }).expiresAt
  if (typeof expiresAt !== 'string') return undefined
  const parsed = Date.parse(expiresAt)
  return Number.isNaN(parsed) ? undefined : parsed
}

function parseToken(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const data = (payload as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return undefined
  const token = (data as { token?: unknown }).token
  return typeof token === 'string' && token ? token : undefined
}

async function mintAccessToken(tenantSlug: string | null): Promise<CachedToken | null> {
  if (typeof fetch === 'undefined') return null
  try {
    const query = tenantSlug ? `?tenant=${encodeURIComponent(tenantSlug)}` : ''
    const response = await fetch(`${resolveApiBasePath()}/auth/access-token${query}`, {
      credentials: 'include',
    })
    if (!response.ok) return null
    const payload: unknown = await response.json()
    const token = parseToken(payload)
    if (!token) return null
    return { token, expiresAtMs: parseExpiresAtMs(payload) ?? Date.now() + FALLBACK_TTL_MS }
  } catch {
    return null
  }
}

function isFresh(entry: CachedToken, now: number = Date.now()): boolean {
  return entry.expiresAtMs - REFRESH_MARGIN_MS > now
}

/**
 * Sync read for the request hot path. Returns the token only when it is
 * fresh enough to use; otherwise null (no fetch here, by design).
 */
export function getCachedAccessToken(tenantSlug: string | null): string | null {
  const entry = tokenCache.get(keyFor(tenantSlug))
  if (!entry || !isFresh(entry)) return null
  return entry.token
}

/**
 * Ensure a fresh token, deduplicating concurrent mints.
 * Resolves null when minting fails — callers fall back to cookies.
 */
export function ensureAccessToken(
  tenantSlug: string | null,
  options?: { force?: boolean }
): Promise<string | null> {
  const key = keyFor(tenantSlug)
  if (!options?.force) {
    const cached = tokenCache.get(key)
    if (cached && isFresh(cached)) return Promise.resolve(cached.token)
  }
  const pending = inflight.get(key)
  // Only dedupe onto a mint that a clear has not fenced off; a stale pending
  // must never answer a post-clear caller, so fall through to a fresh mint.
  if (pending && isCurrentGeneration(key, pending)) return pending.promise
  const entry: InflightEntry = {
    promise: Promise.resolve(null),
    epoch: epochFor(key),
    globalEpoch,
  }
  entry.promise = mintAccessToken(tenantSlug).then((minted) => {
    // Only touch shared state while this run still owns the slot and the
    // generation it started in. A clearAccessTokens() in between fences it.
    const fenced = !isCurrentGeneration(key, entry)
    if (!fenced && inflight.get(key) === entry) inflight.delete(key)
    if (fenced) return null
    if (!minted) {
      if (options?.force) tokenCache.delete(key)
      return null
    }
    tokenCache.set(key, minted)
    return minted.token
  })
  inflight.set(key, entry)
  return entry.promise
}

/**
 * Fire-and-forget refresh when a cached token exists but is near expiry.
 * No-op when nothing is cached, so idle pages and tests stay quiet.
 */
export function refreshAccessTokenIfExpiring(tenantSlug: string | null): void {
  const key = keyFor(tenantSlug)
  const entry = tokenCache.get(key)
  const pending = inflight.get(key)
  if (!entry || isFresh(entry) || (pending && isCurrentGeneration(key, pending))) return
  if (typeof fetch === 'undefined') return
  void ensureAccessToken(tenantSlug, { force: true }).catch(() => {})
}

/** Drop cached tokens: all on sign-out, or one scope on tenant switch. */
export function clearAccessTokens(tenantSlug?: string | null): void {
  if (tenantSlug === undefined) {
    tokenCache.clear()
    // Invalidate every in-flight mint so a late resolution cannot re-populate
    // the cache after sign-out (identity bleed in a shared tab).
    inflight.clear()
    keyEpochs.clear()
    globalEpoch += 1
    return
  }
  const key = keyFor(tenantSlug)
  tokenCache.delete(key)
  keyEpochs.set(key, epochFor(key) + 1)
  inflight.delete(key)
}
