/**
 * KV-backed revision counters for stateless RBAC access tokens.
 *
 * No schema migration required: revisions live in CACHE (KV) only.
 * - `rv` (auth revision): bumped when a user's tenant membership changes.
 * - `grv` (global auth revision): bumped when a user's GLOBAL role changes.
 *   Tenant tokens cannot express a global-role change (their `rv` is
 *   user+tenant scoped), so the global revision is its own key.
 * - `pv` (permission revision): bumped when a tenant's roles or
 *   permissions change.
 *
 * Guard behavior: tokens fresher than CHECK_AFTER_SECONDS skip the KV
 * read entirely (zero I/O). Older tokens do a single cheap KV read;
 * on mismatch the guard returns `stale` and the caller rejects with
 * `TOKEN_STALE`, so the client refreshes via `GET /api/auth/access-token`.
 *
 * Failure-mode policy (decided 2026-11-30, lane r3b-revocation-staleness) —
 * it follows the loud-skip convention documented in
 * `cache/cdn-purge.service.ts:103-164` (explicit outcome + counter + warn):
 *
 * | KV read outcome | revocation check | why |
 * |-----------------|------------------|-----|
 * | value present   | compare          | normal path |
 * | key absent      | PASS (open)      | nothing to compare against; failing closed would lock every principal out once the 7-day key TTL expires |
 * | read threw      | FAIL closed      | an outage must not silently disable revocation; see the availability note below |
 * | binding absent  | PASS (open)      | local/dev/test run without CACHE; TTL bounds staleness |
 *
 * Availability cost of failing closed, and who absorbs it: `stale` becomes a 401
 * at api-security.plugin.ts:326, and the only minter is `GET /api/auth/access-token`,
 * which is itself `{ auth: true }` and resolves the actor from the SESSION
 * (app.ts:307). So a cookie client degrades to session/D1 auth on refresh, but a
 * bearer-only caller has no refresh path and stays 401 until KV recovers. That is
 * the accepted trade (revocation must not silently switch off), not an oversight —
 * changing it needs an owner decision, not a patch here.
 *
 * Writes (bumps) stay best-effort but are LOUD: a failed bump widens the
 * staleness window, so it is counted (`auth_revision_bump_failed_total`)
 * and warned instead of swallowed.
 */

import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'

export const AUTH_REVISION_CHECK_AFTER_SECONDS = 60
export const AUTH_REVISION_KV_TTL_SECONDS = 60 * 60 * 24 * 7

/** Sentinel tenant segment marking the user's global-role revision key. */
const GLOBAL_TENANT_SEGMENT = '*global*'

export type RevisionReadStatus = 'value' | 'missing' | 'error' | 'unconfigured'

export type RevisionRead<TValue> = {
  status: RevisionReadStatus
  value?: TValue
}

type RevisionValue = number

function authRevisionKey(userId: string, tenantId: string): string {
  return `authrev:v1:${userId}:${tenantId}`
}

function globalAuthRevisionKey(userId: string): string {
  return authRevisionKey(userId, GLOBAL_TENANT_SEGMENT)
}

function permissionRevisionKey(tenantId: string): string {
  return `permrev:v1:${tenantId}`
}

function parseRevision(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) return undefined
  return value
}

/**
 * Isolate-local revision L1 (60s, bounded 1024 FIFO). Aged bearer tokens
 * otherwise pay up to 3 KV reads per request for the token's whole
 * 600s-after-the-first-60s life. `error` results are never cached (an
 * outage must fail closed on the next request, not for a minute), and
 * writeRevision seeds the cache so an own-isolate bump is visible
 * immediately. Cost: cross-isolate revocation lag grows by ≤60s on top
 * of the existing 60s young-token grace — bounded well under token TTL.
 */
const REVISION_L1_TTL_MS = 60_000
const REVISION_L1_MAX = 1024
type RevisionL1Entry = { state: RevisionRead<RevisionValue>; expiresAt: number }
// Keyed by KV binding identity: one CACHE binding per isolate in prod, while
// tests mint a fresh mock KV per case — a flat Map would leak revisions
// across test cases that reuse user/tenant ids.
const revisionL1ByKv = new WeakMap<object, Map<string, RevisionL1Entry>>()

function revisionL1For(kv: object): Map<string, RevisionL1Entry> {
  let map = revisionL1ByKv.get(kv)
  if (!map) {
    map = new Map()
    revisionL1ByKv.set(kv, map)
  }
  return map
}

function revisionL1Get(kv: object, key: string): RevisionRead<RevisionValue> | undefined {
  const map = revisionL1ByKv.get(kv)
  const hit = map?.get(key)
  if (!hit) return undefined
  if (hit.expiresAt <= Date.now()) {
    map?.delete(key)
    return undefined
  }
  return hit.state
}

function revisionL1Set(kv: object, key: string, state: RevisionRead<RevisionValue>): void {
  const map = revisionL1For(kv)
  if (map.size >= REVISION_L1_MAX) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, { state, expiresAt: Date.now() + REVISION_L1_TTL_MS })
}

async function readRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  key: string
): Promise<RevisionRead<RevisionValue>> {
  if (!kv) return { status: 'unconfigured' }
  const cached = revisionL1Get(kv, key)
  if (cached) return cached
  try {
    const raw = await kv.get(key)
    if (raw === null || raw === undefined) {
      const state: RevisionRead<RevisionValue> = { status: 'missing' }
      revisionL1Set(kv, key, state)
      return state
    }
    const value = parseRevision(raw)
    if (value === undefined) {
      const state: RevisionRead<RevisionValue> = { status: 'missing' }
      revisionL1Set(kv, key, state)
      return state
    }
    const state: RevisionRead<RevisionValue> = { status: 'value', value }
    revisionL1Set(kv, key, state)
    return state
  } catch (err) {
    incrementMetric('auth_revision_read_failed_total', { key: key.startsWith('permrev') ? 'permission' : 'auth' })
    logger.warn('auth_revision_read_failed', {
      error: err instanceof Error ? err.message : String(err),
      detail: 'revocation state unknown for this key',
    })
    return { status: 'error' }
  }
}

async function writeRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  key: string,
  value: RevisionValue
): Promise<RevisionValue> {
  if (!kv?.put) return value
  try {
    await kv.put(key, String(value), { expirationTtl: AUTH_REVISION_KV_TTL_SECONDS })
    revisionL1Set(kv, key, { status: 'value', value })
    return value
  } catch (err) {
    incrementMetric('auth_revision_bump_failed_total', {
      key: key.startsWith('permrev') ? 'permission' : 'auth',
    })
    logger.warn('auth_revision_bump_failed', {
      error: err instanceof Error ? err.message : String(err),
      detail: 'stale window extended until TTL expiry',
    })
    return value
  }
}

async function bumpRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  key: string
): Promise<RevisionValue> {
  const state = await readRevision(kv, key)
  // On 'error' the current counter is unknown; bumping from 0 can only
  // under-count, never skip a bump, and the next successful read reconciles.
  const next = (state.status === 'value' ? state.value : undefined) ?? 0
  return writeRevision(kv, key, next + 1)
}

/** Current auth revision for a user+tenant. Undefined = unknown (treat as fresh). */
export async function getAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string,
  tenantId: string
): Promise<number | undefined> {
  const state = await readRevision(kv, authRevisionKey(userId, tenantId))
  return state.status === 'value' ? state.value : undefined
}

/** Full read outcome, so callers can fail closed on an outage instead of on a miss. */
export function readAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string,
  tenantId: string
): Promise<RevisionRead<RevisionValue>> {
  return readRevision(kv, authRevisionKey(userId, tenantId))
}

/** Current global-role revision for a user. Undefined = unknown (treat as fresh). */
export async function getGlobalAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string
): Promise<number | undefined> {
  const state = await readRevision(kv, globalAuthRevisionKey(userId))
  return state.status === 'value' ? state.value : undefined
}

/** Full read outcome for the global-role revision. */
export function readGlobalAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string
): Promise<RevisionRead<RevisionValue>> {
  return readRevision(kv, globalAuthRevisionKey(userId))
}

/** Current permission revision for a tenant. Undefined = unknown (treat as fresh). */
export async function getPermissionRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  tenantId: string
): Promise<number | undefined> {
  const state = await readRevision(kv, permissionRevisionKey(tenantId))
  return state.status === 'value' ? state.value : undefined
}

/** Full read outcome for the tenant permission revision. */
export function readPermissionRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  tenantId: string
): Promise<RevisionRead<RevisionValue>> {
  return readRevision(kv, permissionRevisionKey(tenantId))
}

/** Best-effort bump after tenant-membership changes. Returns new revision. */
export async function bumpAuthRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  userId: string,
  tenantId: string
): Promise<number> {
  return bumpRevision(kv, authRevisionKey(userId, tenantId))
}

/**
 * Best-effort bump after a user's GLOBAL role changes (demotion, removal,
 * forced logout of a global principal). Returns new revision.
 */
export async function bumpGlobalAuthRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  userId: string
): Promise<number> {
  return bumpRevision(kv, globalAuthRevisionKey(userId))
}

/** Best-effort bump after role/permission definition changes. Returns new revision. */
export async function bumpPermissionRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  tenantId: string
): Promise<number> {
  return bumpRevision(kv, permissionRevisionKey(tenantId))
}

/** True when the token is young enough to skip the KV revision check. */
export function isTokenFresh(
  iat: number | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  thresholdSeconds: number = AUTH_REVISION_CHECK_AFTER_SECONDS
): boolean {
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return false
  // A far-future iat is not "young" — it would skip the revocation check
  // indefinitely. 60s of clock skew is tolerated; beyond that, recheck.
  if (iat > nowSeconds + 60) return false
  return nowSeconds - iat < thresholdSeconds
}

/** A raw number is the legacy shape: present value only. */
export type RevisionInput = RevisionValue | RevisionRead<RevisionValue>

/**
 * True when embedded revisions match (or are newer than) stored revisions.
 *
 * Per-revision rules, mirroring the read policy above:
 * - stored `missing` / `unconfigured` (or undefined, legacy callers): open,
 *   because there is nothing to compare against and TTL bounds the risk.
 * - stored `error`: closed — a KV outage must not disable revocation.
 * - stored `value` + token claim absent: open, because a token minted before
 *   the claim existed cannot be proven older than the bump.
 */
export function isRevisionFresh(input: {
  tokenRv?: number
  tokenPv?: number
  tokenGrv?: number
  storedRv?: RevisionInput
  storedPv?: RevisionInput
  storedGrv?: RevisionInput
}): boolean {
  return (
    revisionAllows(input.tokenRv, input.storedRv) &&
    revisionAllows(input.tokenPv, input.storedPv) &&
    revisionAllows(input.tokenGrv, input.storedGrv)
  )
}

function revisionAllows(
  tokenValue: number | undefined,
  stored: RevisionInput | undefined
): boolean {
  if (stored === undefined) return true
  const state: RevisionRead<RevisionValue> =
    typeof stored === 'number' ? { status: 'value', value: stored } : stored
  if (state.status === 'missing' || state.status === 'unconfigured') return true
  if (state.status === 'error') return false
  if (tokenValue === undefined) return true
  return tokenValue >= (state.value as number)
}

/**
 * Stricter rule for the global-role revision on global-only tokens: a token
 * that carries no revision claim at all cannot prove it survived the bump, so
 * it is revoked once a bump exists.
 */
export function isGlobalRevisionRevoked(input: {
  tokenGrv?: number
  storedGrv?: RevisionInput
}): boolean {
  if (input.storedGrv === undefined) return false
  const state: RevisionRead<RevisionValue> =
    typeof input.storedGrv === 'number'
      ? { status: 'value', value: input.storedGrv }
      : input.storedGrv
  if (state.status === 'missing' || state.status === 'unconfigured') return false
  if (state.status === 'error') return true
  if (input.tokenGrv === undefined) return true
  return input.tokenGrv < (state.value as number)
}
