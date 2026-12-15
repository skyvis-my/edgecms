import { resolveApiBasePath } from './api-base-path'
import { ApiClientError, toApiClientError } from './api-error'
import {
  clearAccessTokens,
  ensureAccessToken,
  getCachedAccessToken,
  refreshAccessTokenIfExpiring,
} from './access-token'
import { getCookie } from './cookies'
import { logger } from './logger'
import { clearQueryCache, invalidateDashboardAfterWrite } from './query-client'
import { isValidTenantSlug } from './tenant-slug'
import {
  ACTIVE_TENANT_STORAGE_KEY,
  TENANT_SWITCH_EVENT,
  getCurrentTenantSlug,
} from './tenant-storage'
import { prefixTenantPath } from './tenant-path'

type EdenLikeSuccess<T> = {
  data: T
  error: null
}

type EdenLikeFailure = {
  data: null
  error: unknown
}

type ApiEnvelope<T> =
  | {
      success: true
      data: T
    }
  | {
      success: false
      error: {
        code: string
        message: string
      }
    }

export { resolveApiBasePath } from './api-base-path'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const CSRF_COOKIE_NAME = 'csrf_token'
let cachedTenantSlug: string | null | undefined

/**
 * Storage, switch events and explicit callers are all independent sources for
 * the active slug, and a crafted/legacy value can reach `request()` without ever
 * passing through `setCurrentTenantSlug`. Revalidate here so the `x-tenant`
 * header and the tenant path segment never receive an unvalidated value.
 */
function scopeTenantSlug(slug: string | null | undefined): string | null {
  if (slug === null || slug === undefined) return null
  if (isValidTenantSlug(slug)) return slug
  // Length only: the value is attacker-controlled and may contain newlines.
  logger.warn('invalid_tenant_slug_dropped', { length: String(slug).length })
  return null
}

function getCachedTenantSlug(): string | null {
  if (cachedTenantSlug !== undefined) {
    if (cachedTenantSlug === null) {
      const refreshed = scopeTenantSlug(getCurrentTenantSlug())
      if (refreshed) {
        cachedTenantSlug = refreshed
      }
    }
    return cachedTenantSlug
  }
  cachedTenantSlug = scopeTenantSlug(getCurrentTenantSlug())
  return cachedTenantSlug
}

if (typeof window !== 'undefined') {
  window.addEventListener(TENANT_SWITCH_EVENT, (event) => {
    const detail = (event as CustomEvent<{ slug: string | null }>).detail
    cachedTenantSlug = scopeTenantSlug(detail?.slug ?? null)
    // Drop the previous scope's token; the next request mints lazily and the
    // authenticated layout prefetches. Never the old tenant's token.
    clearAccessTokens()
    // Drop the previous tenant's cached data so it can never render under
    // the new tenant (query keys are tenant-scoped, but clear eagerly).
    clearQueryCache('workspace-switch')
  })
  window.addEventListener('storage', (event) => {
    if (event.key === ACTIVE_TENANT_STORAGE_KEY) {
      cachedTenantSlug = scopeTenantSlug(event.newValue)
      // Cross-tab tenant switch: same cache-leak risk as in-tab switches.
      clearAccessTokens()
      clearQueryCache()
    }
  })
}

async function getOrFetchCsrfToken(): Promise<string | undefined> {
  const existing = getCookie(CSRF_COOKIE_NAME)
  if (existing) return existing

  if (typeof document === 'undefined' || typeof fetch === 'undefined') return undefined
  const response = await fetch(`${resolveApiBasePath()}/csrf`, {
    method: 'GET',
    credentials: 'include',
  })
  if (!response.ok) return undefined

  const payload = (await response.json()) as ApiEnvelope<{ csrfToken: string }>
  if (payload.success) return payload.data.csrfToken
  return getCookie(CSRF_COOKIE_NAME)
}

export function normalizeEdenResponse<T>(result: EdenLikeSuccess<T> | EdenLikeFailure): T {
  if (result.error === null) {
    if (result.data === null) {
      throw new ApiClientError({ message: 'Eden response is missing data' })
    }
    return result.data
  }

  throw toApiClientError(result.error)
}

function isApiEnvelope(value: unknown): value is ApiEnvelope<unknown> {
  if (typeof value !== 'object' || value === null || !('success' in value)) return false
  const candidate = value as { success: unknown; error?: unknown }
  if (candidate.success === true) return true
  if (candidate.success === false) {
    // Ticket 9: a failure envelope must carry error.code/message strings —
    // a non-standard shape (e.g. legacy `{ success: false, err: {...} }`)
    // must not reach `payload.error.code` destructuring and crash the client.
    const error = candidate.error
    return (
      typeof error === 'object' &&
      error !== null &&
      typeof (error as { code?: unknown }).code === 'string' &&
      typeof (error as { message?: unknown }).message === 'string'
    )
  }
  return false
}

/**
 * 401 codes that mean "the bearer token is the problem", not "the session is
 * gone". TOKEN_STALE: server revision mismatch (demotion) — mint fresh and
 * retry with it. JWT_INVALID / JWT_REQUIRED: the header itself failed
 * validation (expired by clock skew or the client's fallback TTL, malformed,
 * wrong issuer/audience) — the bearer is evaluated before the cookie, so a
 * stale header must not mask a valid cookie session. All of these are retried
 * at most once per request; only the post-retry outcome surfaces upward.
 */
const ACCESS_TOKEN_401_CODES = new Set(['TOKEN_STALE', 'JWT_INVALID', 'JWT_REQUIRED'])

function envelopeErrorCode(payload: unknown, status: number): string | null {
  if (status !== 401) return null
  if (!isApiEnvelope(payload) || payload.success) return null
  return payload.error.code
}

/**
 * True when a surfaced error is a token-lifecycle 401. Session-expiry flows
 * (main.tsx QueryCache onError) must reserve sign-out + redirect for genuine
 * session-level unauthorized codes, not for an expired bearer header the
 * retry path already tried to heal.
 */
export function isAccessTokenClassError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.status === 401 &&
    typeof error.code === 'string' &&
    ACCESS_TOKEN_401_CODES.has(error.code)
  )
}

async function readPayload(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return null
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

async function fetchWithAccessToken(
  url: string,
  fetchOptions: RequestInit,
  headers: Record<string, string>,
  tenantSlug: string | null
): Promise<{ response: Response; payload: unknown }> {
  const token = getCachedAccessToken(tenantSlug)
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  } else {
    refreshAccessTokenIfExpiring(tenantSlug)
  }
  const response = await fetch(url, { ...fetchOptions, headers: { ...headers } })
  const payload = await readPayload(response)

  const code = envelopeErrorCode(payload, response.status)
  // TOKEN_STALE can only be produced against a presented bearer; the JWT_*
  // codes only make the header the suspect when we actually sent one. Never
  // retry a session-level code (e.g. UNAUTHORIZED): that is the caller's
  // problem to route to session expiry, and a blind retry doubles load.
  const retryable =
    code === 'TOKEN_STALE' || (code !== null && ACCESS_TOKEN_401_CODES.has(code) && Boolean(token))
  if (!retryable) {
    return { response, payload }
  }

  // One bounded retry per request. Any 401 from this response surfaces
  // upward unchanged — no second retry, no retry loop.
  clearAccessTokens(tenantSlug)
  const retryHeaders = { ...headers }
  if (code === 'TOKEN_STALE') {
    const freshToken = await ensureAccessToken(tenantSlug, { force: true }).catch(() => null)
    if (freshToken) {
      retryHeaders['Authorization'] = `Bearer ${freshToken}`
    } else {
      delete retryHeaders['Authorization']
    }
  } else {
    // JWT-class: the bearer failed validation while the cookie session may be
    // perfectly good. Retry cookie-only instead of escalating to sign-out.
    delete retryHeaders['Authorization']
  }
  const retry = await fetch(url, { ...fetchOptions, headers: retryHeaders })
  return { response: retry, payload: await readPayload(retry) }
}

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  options?: { tenantSlug?: string | null; bodyType?: 'json' | 'multipart'; signal?: AbortSignal }
): Promise<T> {
  const headers: Record<string, string> = {}
  const tenantSlug = scopeTenantSlug(options?.tenantSlug ?? getCachedTenantSlug())
  const bodyType = options?.bodyType ?? 'json'

  if (tenantSlug) {
    headers['x-tenant'] = tenantSlug
  }

  if (!SAFE_METHODS.has(method) && body !== undefined && bodyType === 'json') {
    headers['Content-Type'] = 'application/json'
  }

  if (!SAFE_METHODS.has(method)) {
    const csrfToken = await getOrFetchCsrfToken()
    if (csrfToken) {
      headers['x-csrf-token'] = csrfToken
    }
  }

  const tenantPath = prefixTenantPath(path, tenantSlug)
  const fetchOptions: RequestInit = {
    method,
    credentials: 'include',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    signal: options?.signal,
  }
  if (!SAFE_METHODS.has(method) && body !== undefined) {
    fetchOptions.body = bodyType === 'multipart' ? (body as FormData) : JSON.stringify(body)
  }
  const { response, payload } = await fetchWithAccessToken(
    `${resolveApiBasePath()}${tenantPath}`,
    fetchOptions,
    headers,
    tenantSlug
  )

  if (!response.ok) {
    if (isApiEnvelope(payload) && !payload.success) {
      throw new ApiClientError({
        status: response.status,
        code: payload.error.code,
        message: payload.error.message,
        body: payload,
      })
    }

    throw new ApiClientError({
      status: response.status,
      message: response.statusText || 'Request failed',
      body: payload,
    })
  }

  if (!SAFE_METHODS.has(method) && (!isApiEnvelope(payload) || payload.success)) {
    invalidateDashboardAfterWrite(path)
  }

  if (isApiEnvelope(payload)) {
    if (payload.success) {
      const envelope = payload as { success: true; data: unknown; [key: string]: unknown }
      const envelopeKeys = Object.keys(envelope).filter((key) => key !== 'success')
      if (envelopeKeys.length === 1 && envelopeKeys[0] === 'data') {
        return envelope.data as T
      }

      return Object.fromEntries(Object.entries(envelope).filter(([key]) => key !== 'success')) as T
    }

    throw new ApiClientError({
      status: response.status,
      code: payload.error.code,
      message: payload.error.message,
      body: payload,
    })
  }

  return payload as T
}

export const edenGet = <T>(path: string, options?: { signal?: AbortSignal }) =>
  request<T>('GET', path, undefined, options)
export const edenPost = <T>(path: string, body?: unknown, options?: { signal?: AbortSignal }) =>
  request<T>('POST', path, body, options)
export const edenPostMultipart = <T>(path: string, body: FormData) =>
  request<T>('POST', path, body, { bodyType: 'multipart' })
export const edenPut = <T>(path: string, body?: unknown) => request<T>('PUT', path, body)
export const edenPatch = <T>(path: string, body?: unknown) => request<T>('PATCH', path, body)
export const edenDelete = <T = void>(path: string) => request<T>('DELETE', path)

export const edenPostForTenant = <T>(path: string, body: unknown, tenantSlug: string | null) =>
  request<T>('POST', path, body, { tenantSlug })
