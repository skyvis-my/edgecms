import { clearQueryCache, invalidateDashboardAfterWrite } from './query-client'
import { treaty } from '@elysia/eden'
import type { App } from 'edgecms-api/contract'
import { resolveApiBasePath } from './api-base-path'
import { ApiClientError, toApiClientError } from './api-error'
import {
  clearAccessTokens,
  ensureAccessToken,
  getCachedAccessToken,
  refreshAccessTokenIfExpiring,
} from './access-token'
import { getCookie } from './cookies'
import {
  ACTIVE_TENANT_STORAGE_KEY,
  TENANT_SWITCH_EVENT,
  getCurrentTenantSlug,
} from './tenant-storage'
import { prefixTenantPath } from './tenant-path'
import { isValidTenantSlug } from './tenant-slug'
import { logger } from './logger'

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

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type BodyType = 'json' | 'multipart'
type FailedApiEnvelope = Extract<ApiEnvelope<unknown>, { success: false }>

export { resolveApiBasePath } from './api-base-path'

export const eden = treaty<App>(resolveApiBasePath())
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const CSRF_COOKIE_NAME = 'csrf_token'
let cachedTenantSlug: string | null | undefined

/**
 * Storage, switch events and explicit callers are all independent sources for
 * the active slug, and a crafted/legacy value can reach `request()` without ever
 * passing through `setCurrentTenantSlug`. Revalidate here so the `x-tenant`
 * header and the tenant path segment never receive an unvalidated value.
 * (Ticket 7: MAIN port.)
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
    clearAccessTokens()
    clearQueryCache('workspace-switch')
  })
  window.addEventListener('storage', (event) => {
    if (event.key === ACTIVE_TENANT_STORAGE_KEY) {
      cachedTenantSlug = scopeTenantSlug(event.newValue)
      clearAccessTokens()
      clearQueryCache()
    }
  })
}

async function getOrFetchCsrfToken(): Promise<string | undefined> {
  const existing = getCookie(CSRF_COOKIE_NAME)
  if (existing) return existing

  if (typeof document === 'undefined' || typeof fetch === 'undefined') return undefined
  // A failed bootstrap fetch must not reject every unsafe request (the
  // request proceeds without the header and the server answers CSRF_REQUIRED
  // for paths that need it, exactly like a missing cookie).
  try {
    const response = await fetch(`${resolveApiBasePath()}/csrf`, {
      method: 'GET',
      credentials: 'include',
    })
    if (!response.ok) return undefined

    const payload = (await response.json()) as ApiEnvelope<{ csrfToken: string }>
    if (payload.success) return payload.data.csrfToken
  } catch {
    return undefined
  }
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
 * R7 P2 (MAIN parity): 401 codes that mean "the bearer token is the
 * problem", not "the session is gone". TOKEN_STALE: revision mismatch —
 * mint fresh and retry. JWT_INVALID / JWT_REQUIRED: the header failed
 * validation (clock skew, malformed, wrong issuer) while the cookie
 * session may be perfectly good — retry cookie-only once instead of
 * escalating to sign-out. Only the post-retry outcome surfaces upward.
 */
const ACCESS_TOKEN_401_CODES = new Set(['TOKEN_STALE', 'JWT_INVALID', 'JWT_REQUIRED'])

function envelopeErrorCode(payload: unknown, status: number): string | null {
  if (status !== 401) return null
  if (!isApiEnvelope(payload) || payload.success) return null
  return payload.error.code
}

/**
 * True when a surfaced error is a token-lifecycle 401. Session-expiry
 * flows (main.tsx QueryCache onError) must reserve sign-out for genuine
 * session-level unauthorized codes.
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
  // codes only make the header the suspect when we actually sent one.
  // Never retry a session-level code (e.g. UNAUTHORIZED): that is the
  // caller's problem to route to session expiry.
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
    // JWT-class: retry cookie-only instead of escalating to sign-out.
    delete retryHeaders['Authorization']
  }
  const retry = await fetch(url, { ...fetchOptions, headers: retryHeaders })
  return { response: retry, payload: await readPayload(retry) }

  return { response, payload }
}

function isSafeMethod(method: HttpMethod): boolean {
  return SAFE_METHODS.has(method)
}

function envelopeError(status: number, payload: FailedApiEnvelope): ApiClientError {
  return new ApiClientError({
    status,
    code: payload.error.code,
    message: payload.error.message,
    body: payload,
  })
}

async function buildRequestHeaders(
  method: HttpMethod,
  body: unknown,
  bodyType: BodyType,
  tenantSlug: string | null
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {}

  if (tenantSlug) {
    headers['x-tenant'] = tenantSlug
  }

  if (!isSafeMethod(method) && body !== undefined && bodyType === 'json') {
    headers['Content-Type'] = 'application/json'
  }

  if (!isSafeMethod(method)) {
    const csrfToken = await getOrFetchCsrfToken()
    if (csrfToken) {
      headers['x-csrf-token'] = csrfToken
    }
  }

  return headers
}

function buildFetchOptions(
  method: HttpMethod,
  body: unknown,
  bodyType: BodyType,
  headers: Record<string, string>
): RequestInit {
  const fetchOptions: RequestInit = {
    method,
    credentials: 'include',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  }
  if (!isSafeMethod(method) && body !== undefined) {
    fetchOptions.body = bodyType === 'multipart' ? (body as FormData) : JSON.stringify(body)
  }
  return fetchOptions
}

function throwIfResponseFailed(response: Response, payload: unknown): void {
  if (response.ok) return

  if (isApiEnvelope(payload) && !payload.success) {
    throw envelopeError(response.status, payload)
  }

  throw new ApiClientError({
    status: response.status,
    message: response.statusText || 'Request failed',
    body: payload,
  })
}

function unwrapSuccessEnvelope<T>(payload: Extract<ApiEnvelope<unknown>, { success: true }>): T {
  const envelope = payload as { success: true; data: unknown; [key: string]: unknown }
  const envelopeKeys = Object.keys(envelope).filter((key) => key !== 'success')
  if (envelopeKeys.length === 1 && envelopeKeys[0] === 'data') {
    return envelope.data as T
  }

  return Object.fromEntries(Object.entries(envelope).filter(([key]) => key !== 'success')) as T
}

function unwrapResponsePayload<T>(payload: unknown, status: number): T {
  if (!isApiEnvelope(payload)) return payload as T

  if (payload.success) {
    return unwrapSuccessEnvelope<T>(payload)
  }

  throw envelopeError(status, payload)
}

async function request<T>(
  method: HttpMethod,
  path: string,
  body?: unknown,
  options?: {
    tenantSlug?: string | null
    bodyType?: BodyType
    signal?: AbortSignal
    idempotencyKey?: string
  }
): Promise<T> {
  // Ticket 7: an explicit tenantSlug (including null = global route) is a
  // caller pin and must never fall back to the ambient cached tenant; only
  // an omitted option resolves ambient. Explicit values are still validated.
  const tenantSlug =
    options && 'tenantSlug' in options
      ? scopeTenantSlug(options.tenantSlug)
      : getCachedTenantSlug()
  const bodyType = options?.bodyType ?? 'json'

  const headers = await buildRequestHeaders(method, body, bodyType, tenantSlug)
  // R8 P1#12 (MAIN parity): stable replay key for offline httpMutations.
  // R34 P2-4: mint a first-attempt key too; stashed on thrown errors below
  // so the offline hook can persist it for lost-response replay dedup.
  const mintedIdempotencyKey =
    !SAFE_METHODS.has(method) && !options?.idempotencyKey ? crypto.randomUUID() : undefined
  if (!SAFE_METHODS.has(method) && (options?.idempotencyKey ?? mintedIdempotencyKey)) {
    headers['Idempotency-Key'] = options?.idempotencyKey ?? mintedIdempotencyKey!
  }
  const fetchOptions = buildFetchOptions(method, body, bodyType, headers)
  if (options?.signal) {
    fetchOptions.signal = options.signal
  }
  const tenantPath = prefixTenantPath(path, tenantSlug)

  try {
    const { response, payload } = await fetchWithAccessToken(
      `${resolveApiBasePath()}${tenantPath}`,
      fetchOptions,
      headers,
      tenantSlug
    )

    throwIfResponseFailed(response, payload)

    const result = unwrapResponsePayload<T>(payload, response.status)
    if (!SAFE_METHODS.has(method)) invalidateDashboardAfterWrite(path)
    return result
  } catch (error) {
    // R34 P2-4: stash the minted first-attempt key on the thrown error.
    if (mintedIdempotencyKey && error && typeof error === 'object') {
      ;(error as { idempotencyKey?: string }).idempotencyKey ??= mintedIdempotencyKey
    }
    throw error
  }
}

export const edenGet = <T>(
  path: string,
  options?: { signal?: AbortSignal; tenantSlug?: string | null }
) =>
  request<T>('GET', path, undefined, options)
export const edenPost = <T>(
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('POST', path, body, options)
export const edenPostMultipart = <T>(path: string, body: FormData) =>
  request<T>('POST', path, body, { bodyType: 'multipart' })
export const edenPut = <T>(
  path: string,
  body?: unknown,
  options?: { tenantSlug?: string | null; signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('PUT', path, body, options)
export const edenPatch = <T>(
  path: string,
  body?: unknown,
  options?: { tenantSlug?: string | null; signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('PATCH', path, body, options)
export const edenDelete = <T = void>(
  path: string,
  options?: { tenantSlug?: string | null; signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('DELETE', path, undefined, options)

export const edenPostForTenant = <T>(
  path: string,
  body: unknown,
  tenantSlug: string | null,
  options?: { signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('POST', path, body, { tenantSlug, ...options })
export const edenPutForTenant = <T>(
  path: string,
  body: unknown,
  tenantSlug: string | null,
  options?: { signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('PUT', path, body, { tenantSlug, ...options })
export const edenDeleteForTenant = <T = void>(
  path: string,
  tenantSlug: string | null,
  options?: { signal?: AbortSignal; idempotencyKey?: string }
) => request<T>('DELETE', path, undefined, { tenantSlug, ...options })
