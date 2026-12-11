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

// NOTE (bundle): deliberately zod-free module. The entry chunk imports
// `buildRelativeRedirect` from here; the zod-backed `redirectSearchSchema`
// lives in `./redirect-search-schema` so route-only zod stays out of the
// entry preload graph (W4-05R F2).

/**
 * Builds the `redirect` search param — always a same-origin relative path.
 * `location.href` is absolute and can never satisfy `redirectSearchSchema`, so
 * callers must not pass it: that silently broke "return to the page you were on"
 * after session expiry.
 */
export function buildRelativeRedirect(location: {
  pathname?: string
  search?: unknown
  hash?: unknown
  href?: string
}): string {
  const pathname = typeof location.pathname === 'string' ? location.pathname : ''
  const search = typeof location.search === 'string' ? location.search : ''
  const hash = typeof location.hash === 'string' ? location.hash : ''
  if (pathname.startsWith('/')) {
    return `${pathname}${search}${hash}`
  }

  const rawHref = typeof location.href === 'string' ? location.href.trim() : ''
  // Protocol-relative already escapes the origin; there is no safe relative form.
  if (!rawHref || rawHref.startsWith('//')) return ''

  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    const url = new URL(rawHref, base)
    if (!url.pathname.startsWith('/')) return ''
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return ''
  }
}
