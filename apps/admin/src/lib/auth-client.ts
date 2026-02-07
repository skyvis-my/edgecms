import { createAuthClient } from 'better-auth/react'
import { clearCachedSession, getSessionWithLocalCache } from './session-fetch'

function resolveAuthBaseUrl() {
  const origin = globalThis.location?.origin
  if (origin && origin !== 'null') {
    return origin
  }
  return 'http://localhost'
}

/**
 * better-auth React client for the admin SPA.
 *
 * Since the admin app is served from the same Cloudflare Worker origin
 * as the API, we use a relative base URL. The better-auth server
 * routes are mounted at `/api/auth/*` in the CMS Worker.
 *
 * This client provides:
 * - `authClient.signIn.email()` for email/password sign-in
 * - `authClient.signUp.email()` for email/password sign-up
 * - `authClient.signOut()` for session termination
 * - `authClient.useSession()` React hook for session state
 * - `authClient.getSession()` for imperative session checks
 */
export const authClient = createAuthClient({
  baseURL: resolveAuthBaseUrl(),
})

export async function getSessionIfNeeded() {
  return getSessionWithLocalCache(() => authClient.getSession())
}

export async function refreshSessionAfterLogin() {
  return getSessionWithLocalCache(() => authClient.getSession(), { forceRefresh: true })
}

export async function signOutAndClearSession() {
  const result = await authClient.signOut()
  clearCachedSession()
  return result
}

/**
 * Convenience re-exports for common auth operations.
 */
export const { signIn, signUp, useSession } = authClient
export const signOut = signOutAndClearSession
