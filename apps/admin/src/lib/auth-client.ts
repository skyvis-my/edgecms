import { createAuthClient } from 'better-auth/react'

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
  baseURL: '/',
})

/**
 * Convenience re-exports for common auth operations.
 */
export const {
  signIn,
  signUp,
  signOut,
  useSession,
  getSession,
} = authClient
