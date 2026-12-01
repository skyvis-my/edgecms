import { z } from 'zod'

/**
 * Single source of truth for "is this post-login redirect target same-origin?"
 *
 * Every auth surface (route search-param validators, sign-in forms, OAuth
 * callbackURLs) must decide through this function — previously three copies
 * with three different strengths existed, and the weakest one invited future
 * misuse. Semantics here are the strongest variant: relative path only, no
 * protocol-relative (`//host`) or backslash (`/\host`) origin escapes, and no
 * control characters, spaces or DEL anywhere in the value.
 *
 * Returns `/` (fail-safe home) for anything that is not a safe same-origin
 * path, including empty, non-string and missing input.
 */
export function getSafeRedirectPath(redirectTo?: string): string {
  if (!redirectTo || typeof redirectTo !== 'string') return '/'
  if (!redirectTo.startsWith('/')) return '/'
  if (redirectTo.startsWith('//') || redirectTo.startsWith('/\\')) return '/'
  if (/[\u0000-\u0020\u007f]/.test(redirectTo)) return '/'
  return redirectTo
}

/**
 * Zod schema for `redirect` search params on auth routes. Delegates the entire
 * decision to `getSafeRedirectPath` so the predicate exists exactly once.
 * Pair with `.optional().catch(undefined)` at the route level so a hostile
 * value falls back to the default landing page instead of failing route
 * matching; `getSafeRedirectPath(undefined)` then yields `/`.
 */
export const redirectSearchSchema = z
  .string()
  .refine((v) => getSafeRedirectPath(v) === v, {
    message: 'redirect must be a same-origin relative path',
  })
