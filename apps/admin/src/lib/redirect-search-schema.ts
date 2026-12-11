import { z } from 'zod'
import { getSafeRedirectPath } from './redirect'

/**
 * Zod schema for `redirect` search params on auth routes. Delegates the entire
 * decision to `getSafeRedirectPath` so the predicate exists exactly once.
 * Pair with `.optional().catch(undefined)` at the route level so a hostile
 * value falls back to the default landing page instead of failing route
 * matching; `getSafeRedirectPath(undefined)` then yields `/`.
 *
 * Kept out of `./redirect` on purpose: the entry chunk imports the pure
 * helpers from there, and this module's zod must not ride along (W4-05R F2).
 */
export const redirectSearchSchema = z
  .string()
  .refine((v) => getSafeRedirectPath(v) === v, {
    message: 'redirect must be a same-origin relative path',
  })
