type RequestEntryPoints = {
  fetch: (request: Request, ...args: unknown[]) => unknown
  handle: (request: Request) => Promise<Response>
}

function rewriteAssetPath(pathname: string): string {
  const parts = pathname.split('/')

  // /api/public/assets/:assetId/:variant.:format
  if (parts.length === 6 && parts[1] === 'api' && parts[2] === 'public' && parts[3] === 'assets') {
    const last = parts[5] ?? ''
    const lastDot = last.lastIndexOf('.')
    if (lastDot > 0 && lastDot < last.length - 1) {
      const variant = last.slice(0, lastDot)
      const format = last.slice(lastDot + 1)
      return `/api/public/assets/${parts[4] ?? ''}/${variant}/${format}`
    }
  }

  // /api/tenants/:tenantSlug/api/public/assets/:assetId/:variant.:format
  if (
    parts.length === 9 &&
    parts[1] === 'api' &&
    parts[2] === 'tenants' &&
    parts[4] === 'api' &&
    parts[5] === 'public' &&
    parts[6] === 'assets'
  ) {
    const last = parts[8] ?? ''
    const lastDot = last.lastIndexOf('.')
    if (lastDot > 0 && lastDot < last.length - 1) {
      const variant = last.slice(0, lastDot)
      const format = last.slice(lastDot + 1)
      return `/api/tenants/${parts[3] ?? ''}/api/public/assets/${parts[7] ?? ''}/${variant}/${format}`
    }
  }

  return pathname
}

export function rewritePublicAssetFormatRequest(request: Request): Request {
  const url = new URL(request.url)
  const rewritten = rewriteAssetPath(url.pathname)
  if (rewritten === url.pathname) return request
  url.pathname = rewritten
  return new Request(url.toString(), request)
}

export function applyPublicAssetFormatAliases<T extends RequestEntryPoints>(app: T): T {
  const originalHandle = app.handle.bind(app)
  const originalFetch = app.fetch.bind(app)

  app.handle = ((request: Request) =>
    originalHandle(rewritePublicAssetFormatRequest(request))) as T['handle']
  app.fetch = ((request: Request, ...args: unknown[]) =>
    originalFetch(rewritePublicAssetFormatRequest(request), ...args)) as T['fetch']

  return app
}
