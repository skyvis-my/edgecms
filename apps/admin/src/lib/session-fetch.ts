const SESSION_CACHE_KEY = 'edgecms:auth-session-cache'

type SessionShape = {
  expiresAt?: string | number | Date | null
} & Record<string, unknown>

export type SessionDataShape = {
  user: Record<string, unknown>
  session: SessionShape
}

type SessionResult = {
  data: SessionDataShape | null
  error: unknown
}

function toEpochMs(value: SessionShape['expiresAt']): number | null {
  if (!value) return null

  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.getTime() : null
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }

  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  return null
}

function isExpired(session: SessionDataShape, now = Date.now()) {
  const expiresAtMs = toEpochMs(session.session.expiresAt)
  if (expiresAtMs === null) {
    return true
  }
  return expiresAtMs <= now
}

export function readCachedSession(): SessionDataShape | null {
  const raw = globalThis.localStorage?.getItem(SESSION_CACHE_KEY)
  if (!raw) return null

  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return null

    if (!('session' in parsed) || !('user' in parsed)) return null

    const candidate = parsed as SessionDataShape
    if (!candidate.session || typeof candidate.session !== 'object') return null
    if (!candidate.user || typeof candidate.user !== 'object') return null

    return candidate
  } catch {
    return null
  }
}

export function writeCachedSession(session: SessionDataShape) {
  globalThis.localStorage?.setItem(SESSION_CACHE_KEY, JSON.stringify(session))
}

export function clearCachedSession() {
  globalThis.localStorage?.removeItem(SESSION_CACHE_KEY)
}

export async function getSessionWithLocalCache(
  fetchSession: () => Promise<SessionResult>,
  options?: { forceRefresh?: boolean }
): Promise<SessionResult> {
  const forceRefresh = options?.forceRefresh ?? false

  if (!forceRefresh) {
    const cached = readCachedSession()
    if (cached && !isExpired(cached)) {
      return { data: cached, error: null }
    }
  }

  const result = await fetchSession()

  if (result.data && !isExpired(result.data)) {
    writeCachedSession(result.data)
  } else {
    clearCachedSession()
  }

  return result
}
