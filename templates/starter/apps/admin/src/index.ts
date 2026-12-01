// This template is generated into a standalone project by `npm create edgecms-app`, so it must
// not import any `@edgecms/*` workspace package: every packages/* workspace is still
// "private": true and absent from the registry, which made the generated app fail its own
// `bun run validate` with "Cannot find module '@edgecms/client'". The sanitizer below is local to
// the starter for that reason. The drift canary lives in the generator instead —
// `packages/create-app/scripts/check-package.ts` fails the repository gate if the real
// `@edgecms/client` entry points or its exported sanitizer name change.
import { sanitizeHtmlString } from './html-sanitize'

export function getAdminBootMessage(apiUrl = 'http://localhost:8787') {
  return `EdgeCMS starter admin ready for ${apiUrl}`
}

/**
 * Normalize the configured API URL to a scheme+host+port origin.
 *
 * The value is interpolated into HTML below, so it must never reach the template
 * verbatim: an env var like `EDGE_CMS_URL=http://x/<script>alert(1)</script>` would
 * otherwise inject markup (and escape its own `<a href>` context) into every rendered
 * page. `new URL(...).origin` also strips any path/query/fragment and rejects
 * non-http(s) schemes such as `javascript:`; anything unparseable falls back to the
 * documented default instead of echoing attacker-controlled text.
 */
export function normalizeApiOrigin(raw: string | undefined): string {
  const fallback = 'http://localhost:8787'
  if (!raw) return fallback
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback
    return url.origin
  } catch {
    return fallback
  }
}

export function createAdminHandler(
  rawApiUrl = process.env.EDGE_CMS_URL || 'http://localhost:8787',
) {
  // Single normalization point: every interpolation below (text and href contexts)
  // uses the sanitized origin, never the raw env value.
  const apiUrl = normalizeApiOrigin(rawApiUrl)
  return function handle(req: Request): Response {
    const url = new URL(req.url)
    if (url.pathname === '/health') {
      return Response.json({ status: 'ok', role: 'admin', apiUrl })
    }

    // Sanitization is per interpolated VALUE, never for the whole document: running the
    // static shell through the sanitizer stripped its own <style> block and <meta> tags
    // (both are blocked elements), so the generated page rendered completely unstyled
    // while protecting nothing — the shell contains no dynamic content. The one dynamic
    // value here is `apiUrl`, already reduced to a scheme+host+port origin by
    // normalizeApiOrigin; `safeApiUrl` is the belt-and-braces boundary any future
    // interpolation of this same shape should follow.
    const safeApiUrl = sanitizeHtmlString(apiUrl)
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>EdgeCMS Starter Admin</title>
  <style>
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 680px; margin: 40px auto; padding: 0 20px; color: #1e293b; background: #f8fafc; }
    .card { background: white; border-radius: 8px; padding: 24px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); border: 1px solid #e2e8f0; }
    h1 { margin-top: 0; color: #0f172a; font-size: 1.5rem; }
    .badge { display: inline-block; background: #dcfce7; color: #15803d; padding: 4px 10px; border-radius: 9999px; font-size: 0.85rem; font-weight: 500; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; font-family: monospace; }
    ul { padding-left: 20px; line-height: 1.6; }
    a { color: #2563eb; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px;">
      <h1>EdgeCMS Starter Admin</h1>
      <span class="badge">Running</span>
    </div>
    <p>Connected API: <code>${safeApiUrl}</code></p>
    <h3>Available Endpoints</h3>
    <ul>
      <li>API Health: <code><a href="${safeApiUrl}/health" target="_blank">${safeApiUrl}/health</a></code></li>
      <li>Public Smoke Entry: <code><a href="${safeApiUrl}/api/tenants/smoke/api/public/smoke-posts/hello-edgecms" target="_blank">${safeApiUrl}/api/tenants/smoke/api/public/smoke-posts/hello-edgecms</a></code></li>
    </ul>
  </div>
</body>
</html>`

    return new Response(html, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  }
}

const apiUrl = normalizeApiOrigin(process.env.EDGE_CMS_URL || 'http://localhost:8787')
const port = Number(process.env.ADMIN_PORT || process.env.PORT || 5173)
// Pass the RAW env value (or undefined): createAdminHandler normalizes internally, so
// the module-boot path and any direct-import caller receive identical treatment.
const handler = createAdminHandler(process.env.EDGE_CMS_URL)

export default {
  port,
  fetch(req: Request): Response {
    return handler(req)
  },
}

if (import.meta.main) {
  console.log(getAdminBootMessage(apiUrl))
  console.log(`EdgeCMS starter admin running on http://localhost:${port}`)
}
