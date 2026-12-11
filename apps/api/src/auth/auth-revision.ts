
export const AUTH_REVISION_CHECK_AFTER_SECONDS = 60
export const AUTH_REVISION_KV_TTL_SECONDS = 60 * 60 * 24 * 7

function authRevisionKey(userId: string, tenantId: string): string {
  return `authrev:v1:${userId}:${tenantId}`
}

function permissionRevisionKey(tenantId: string): string {
  return `permrev:v1:${tenantId}`
}

function parseRevision(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * Isolate-local revision L1 (60s, bounded 1024 FIFO), keyed by KV binding
 * identity. Aged bearer tokens otherwise pay up to 3 KV reads per request
 * for most of their TTL. Read failures are never cached; kvPut seeds the
 * cache so an own-isolate bump is visible immediately. Cross-isolate
 * revocation lag grows by ≤60s over the existing young-token grace.
 */
const REVISION_L1_TTL_MS = 60_000
const REVISION_L1_MAX = 1024
const revisionL1ByKv = new WeakMap<object, Map<string, { value: string | null; expiresAt: number }>>()

function revisionL1Get(kv: object, key: string): { hit: boolean; value?: string | null } {
  const hit = revisionL1ByKv.get(kv)?.get(key)
  if (!hit) return { hit: false }
  if (hit.expiresAt <= Date.now()) return { hit: false }
  return { hit: true, value: hit.value }
}

function revisionL1Set(kv: object, key: string, value: string | null): void {
  let map = revisionL1ByKv.get(kv)
  if (!map) {
    map = new Map()
    revisionL1ByKv.set(kv, map)
  }
  if (map.size >= REVISION_L1_MAX) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, { value, expiresAt: Date.now() + REVISION_L1_TTL_MS })
}

async function kvGet(
  kv: Pick<KVNamespace, 'get'> | undefined,
  key: string
): Promise<string | null | undefined> {
  if (!kv) return undefined
  const cached = revisionL1Get(kv, key)
  if (cached.hit) return cached.value
  try {
    const value = await kv.get(key)
    revisionL1Set(kv, key, value)
    return value
  } catch {
    return undefined
  }
}

export async function getAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string,
  tenantId: string
): Promise<number | undefined> {
  return parseRevision(await kvGet(kv, authRevisionKey(userId, tenantId)))
}

export async function getPermissionRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  tenantId: string
): Promise<number | undefined> {
  return parseRevision(await kvGet(kv, permissionRevisionKey(tenantId)))
}

async function kvPut(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  key: string,
  value: number
): Promise<number> {
  if (kv?.put) {
    try {
      await kv.put(key, String(value), { expirationTtl: AUTH_REVISION_KV_TTL_SECONDS })
      revisionL1Set(kv, key, String(value))
    } catch {
    }
  }
  return value
}

export async function bumpAuthRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  userId: string,
  tenantId: string
): Promise<number> {
  const current = (await getAuthRevision(kv, userId, tenantId)) ?? 0
  return kvPut(kv, authRevisionKey(userId, tenantId), current + 1)
}

export async function bumpPermissionRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  tenantId: string
): Promise<number> {
  const current = (await getPermissionRevision(kv, tenantId)) ?? 0
  return kvPut(kv, permissionRevisionKey(tenantId), current + 1)
}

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

export function isRevisionFresh(input: {
  tokenRv?: number
  tokenPv?: number
  storedRv?: number
  storedPv?: number
}): boolean {
  if (input.storedRv !== undefined && input.tokenRv !== undefined) {
    if (input.tokenRv < input.storedRv) return false
  }
  if (input.storedPv !== undefined && input.tokenPv !== undefined) {
    if (input.tokenPv < input.storedPv) return false
  }
  return true
}
