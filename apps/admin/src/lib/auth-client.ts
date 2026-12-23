import { clearQueryCache } from './query-client'
import { twoFactorClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'
import { resolveApiBasePath } from './api-base-path'
import { getCookie } from './cookies'
import { clearAccessTokens } from './access-token'
import { clearCachedSession, getSessionWithLocalCache } from './session-fetch'
import type { SessionDataShape } from './session-fetch'

function resolveAuthBaseUrl() {
  const origin = globalThis.location?.origin
  if (origin && origin !== 'null') {
    return origin
  }
  return 'http://localhost'
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const CSRF_COOKIE_NAME = 'csrf_token'

async function ensureCsrfToken(): Promise<string | undefined> {
  const existing = getCookie(CSRF_COOKIE_NAME)
  if (existing) return existing
  if (typeof fetch === 'undefined') return undefined
  try {
    const response = await fetch(`${resolveApiBasePath()}/csrf`, {
      method: 'GET',
      credentials: 'include',
    })
    if (!response.ok) return undefined
    const payload = (await response.json()) as {
      success?: boolean
      data?: { csrfToken?: string }
    }
    return payload?.success ? payload.data?.csrfToken : getCookie(CSRF_COOKIE_NAME)
  } catch {
    return undefined
  }
}

/**
 * Credentialed better-auth POSTs (sign-out, change-password, update-user)
 * ride the session cookie, so the API security plugin requires the
 * double-submit CSRF token on them — with no /api/auth exemption. The bare
 * client sent none, so sign-out always 403'd server-side while this module
 * cleared local state anyway and the session resurrected on next load.
 * Attach the token (minting one first when absent) like eden-client does.
 */
export async function authFetchWithCsrf(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const method = (
    init?.method ??
    (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
  ).toUpperCase()
  if (SAFE_METHODS.has(method)) return fetch(input, init)
  const token = await ensureCsrfToken()
  if (!token) return fetch(input, init)
  const headers = new Headers(
    init?.headers ??
      (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
  )
  if (!headers.has('x-csrf-token')) headers.set('x-csrf-token', token)
  const request =
    typeof Request !== 'undefined' && input instanceof Request
      ? new Request(input, { headers })
      : input
  return fetch(request, { ...init, headers })
}

export const authClient = createAuthClient({
  baseURL: resolveAuthBaseUrl(),
  fetchOptions: {
    customFetchImpl: authFetchWithCsrf,
  },
  plugins: [twoFactorClient()],
})

type SessionResult = {
  data: SessionDataShape | null
  error: unknown
}

type CurrentUserResponse = {
  role?: unknown
}

async function fetchEffectiveCurrentUser(): Promise<CurrentUserResponse | null> {
  const response = await fetch(`${resolveApiBasePath()}/me`, {
    credentials: 'include',
  })

  if (!response.ok) return null
  const body = (await response.json()) as CurrentUserResponse
  return body && typeof body === 'object' ? body : null
}

async function getSessionWithEffectiveRole(): Promise<SessionResult> {
  const result = (await authClient.getSession()) as SessionResult

  if (!result.data) return result

  try {
    const currentUser = await fetchEffectiveCurrentUser()
    if (typeof currentUser?.role !== 'string') return result

    return {
      ...result,
      data: {
        ...result.data,
        user: {
          ...result.data.user,
          role: currentUser.role,
        },
      },
    }
  } catch {
    return result
  }
}

export async function getSessionIfNeeded() {
  return getSessionWithLocalCache(getSessionWithEffectiveRole)
}

export async function refreshSessionAfterLogin() {
  clearQueryCache()
  clearAccessTokens()
  return getSessionWithLocalCache(getSessionWithEffectiveRole, { forceRefresh: true })
}

export async function signOut() {
  const result = await authClient.signOut()
  clearQueryCache()
  clearCachedSession()
  clearAccessTokens()
  return result
}

export const { signIn, signUp, useSession, twoFactor } = authClient
