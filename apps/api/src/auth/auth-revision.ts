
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

/** R11 P1-1 (MAIN parity): tri-state read so the guard can distinguish
 * missing/unconfigured (open — nothing to compare against) from error
 * (closed — an outage must not disable revocation). */
export type RevisionReadStatus = 'value' | 'missing' | 'error' | 'unconfigured'
export type RevisionRead<TValue> = { status: RevisionReadStatus; value?: TValue }

async function readRevisionState(
  kv: Pick<KVNamespace, 'get'> | undefined,
  key: string
): Promise<RevisionRead<number>> {
  if (!kv) return { status: 'unconfigured' }
  try {
    const raw = await kv.get(key)
    if (raw === null || raw === undefined) return { status: 'missing' }
    const value = parseRevision(raw as string)
    if (value === undefined) return { status: 'missing' }
    return { status: 'value', value }
  } catch {
    return { status: 'error' }
  }
}

export function readAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string,
  tenantId: string
): Promise<RevisionRead<number>> {
  return readRevisionState(kv, authRevisionKey(userId, tenantId))
}

export function readPermissionRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  tenantId: string
): Promise<RevisionRead<number>> {
  return readRevisionState(kv, permissionRevisionKey(tenantId))
}


async function kvGet(
  kv: Pick<KVNamespace, 'get'> | undefined,
  key: string
): Promise<string | null | undefined> {
  if (!kv) return undefined
  try {
    return await kv.get(key)
  } catch {
    return undefined
  }
}

export async function getAuthRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  userId: string,
  tenantId: string
): Promise<number | undefined> {
  const state = await readRevisionState(kv, authRevisionKey(userId, tenantId))
  return state.status === 'value' ? state.value : undefined
}

export async function getPermissionRevision(
  kv: Pick<KVNamespace, 'get'> | undefined,
  tenantId: string
): Promise<number | undefined> {
  const state = await readRevisionState(kv, permissionRevisionKey(tenantId))
  return state.status === 'value' ? state.value : undefined
}

async function kvPut(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  key: string,
  value: number
): Promise<number> {
  if (kv?.put) {
    try {
      await kv.put(key, String(value), { expirationTtl: AUTH_REVISION_KV_TTL_SECONDS })
    } catch {
    }
  }
  return value
}

export async function bumpAuthRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  userId: string,
  tenantId: string
): Promise<number | undefined> {
  // R15 P2-5: refuse the write when the counter is unreadable — writing
  // 1 would reset a stored >=2 counter and un-revoke rv>=2 tokens.
  const state = await readRevisionState(kv, authRevisionKey(userId, tenantId))
  if (state.status === 'error') return undefined
  const current = state.status === 'value' ? (state.value ?? 0) : 0
  return kvPut(kv, authRevisionKey(userId, tenantId), current + 1)
}

export async function bumpPermissionRevision(
  kv: (Pick<KVNamespace, 'get'> & Partial<Pick<KVNamespace, 'put'>>) | undefined,
  tenantId: string
): Promise<number | undefined> {
  const state = await readRevisionState(kv, permissionRevisionKey(tenantId))
  if (state.status === 'error') return undefined
  const current = state.status === 'value' ? (state.value ?? 0) : 0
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

export type RevisionInput = number | RevisionRead<number>

function revisionAllows(tokenValue: number | undefined, stored: RevisionInput | undefined): boolean {
  if (stored === undefined) return true
  const state: RevisionRead<number> =
    typeof stored === 'number' ? { status: 'value', value: stored } : stored
  if (state.status === 'missing' || state.status === 'unconfigured') return true
  if (state.status === 'error') return false
  if (tokenValue === undefined) return true
  return tokenValue >= (state.value as number)
}

export function isRevisionFresh(input: {
  tokenRv?: number
  tokenPv?: number
  storedRv?: RevisionInput
  storedPv?: RevisionInput
}): boolean {
  return (
    revisionAllows(input.tokenRv, input.storedRv) &&
    revisionAllows(input.tokenPv, input.storedPv)
  )
}

/** Stricter global rule (MAIN parity): a token with no revision claim
 * cannot prove it survived a bump; error also revokes. */
export function isGlobalRevisionRevoked(input: {
  tokenRv?: number
  storedGrv?: RevisionInput
}): boolean {
  if (input.storedGrv === undefined) return false
  const state: RevisionRead<number> =
    typeof input.storedGrv === 'number'
      ? { status: 'value', value: input.storedGrv }
      : input.storedGrv
  if (state.status === 'missing' || state.status === 'unconfigured') return false
  if (state.status === 'error') return true
  if (input.tokenRv === undefined) return true
  return input.tokenRv < (state.value as number)
}
