import { join } from 'node:path'

/**
 * Fetcher that serves the built admin SPA from disk (ASSETS binding stand-in).
 * SPA fallback: unknown paths → index.html.
 */
export function createStaticAssetsFetcher(distDir: string): Fetcher {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(String(input), init)
      const url = new URL(request.url)
      let pathname = decodeURIComponent(url.pathname)
      if (pathname.endsWith('/')) pathname = `${pathname}index.html`
      if (pathname === '/') pathname = '/index.html'

      const candidate = join(distDir, pathname.replace(/^\/+/, ''))
      // Prevent path escape
      if (!candidate.startsWith(distDir)) {
        return new Response('Forbidden', { status: 403 })
      }

      let file = Bun.file(candidate)
      if (!(await file.exists())) {
        file = Bun.file(join(distDir, 'index.html'))
        if (!(await file.exists())) {
          return new Response('Admin SPA not found. Build apps/admin first.', { status: 404 })
        }
      }

      const headers = new Headers()
      if (file.type) headers.set('content-type', file.type)
      headers.set('cache-control', pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
      // Admin SPA is the highest-value origin: mirror the Workers _headers
      // policy (CSP + clickjacking/sniffing/referrer baselines) here too.
      headers.set('content-security-policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; connect-src 'self'; font-src 'self' data: https://fonts.gstatic.com; frame-src 'self' blob: http://localhost:3000 http://127.0.0.1:3000 http://localhost:* http://127.0.0.1:* https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`)
      headers.set('x-frame-options', 'DENY')
      headers.set('x-content-type-options', 'nosniff')
      headers.set('referrer-policy', 'strict-origin-when-cross-origin')
      headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()')
      return new Response(file, { status: 200, headers })
    },
  } as Fetcher
}
