const requestSessionCache = new WeakMap<Request, Promise<any>>()
const requestSessionHeaders = new WeakMap<Request, Headers>()

/**
 * Response headers from the programmatic getSession call (cookie-cache
 * refresh `set-cookie`), stashed for the response hook to propagate.
 */
export function getSessionResponseHeaders(request: Request): Headers | undefined {
  return requestSessionHeaders.get(request)
}

/**
 * Deduplicates session resolution across multiple middlewares/macros in the same request.
 * Returns the same Promise if already resolving or resolved for this Request.
 *
 * `returnHeaders: true` so the cookie-cache refresh cookie is not discarded:
 * without it, better-auth's 300s cookie cache only survives until the
 * sign-in cookie's embedded expiry, after which every request re-reads
 * session+user from D1 (the SPA session fetch is in-memory cached and does
 * not refresh it). Callers that never propagate the headers (tests/mocks
 * whose getSession returns the bare session) are unaffected: a result
 * without a `response` field passes through untouched.
 */
export async function getSessionForRequest(
  auth: {
    api: {
      getSession: (args: { headers: Headers; returnHeaders: true }) => Promise<any>
    }
  },
  request: Request
): Promise<any> {
  const cached = requestSessionCache.get(request)
  if (cached) return cached
  const sessionPromise = (async () => {
    const result = await auth.api.getSession({ headers: request.headers, returnHeaders: true })
    if (result && typeof result === 'object' && 'response' in result) {
      const headers = (result as { headers?: Headers }).headers
      if (headers) requestSessionHeaders.set(request, headers)
      return (result as { response: any }).response
    }
    return result
  })()
  requestSessionCache.set(request, sessionPromise)
  return sessionPromise
}
