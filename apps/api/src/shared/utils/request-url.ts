const requestUrlCache = new WeakMap<Request, URL>()

export function getRequestUrl(request: Request): URL {
  let url = requestUrlCache.get(request)
  if (!url) {
    url = new URL(request.url)
    requestUrlCache.set(request, url)
  }
  return url
}

export function getRequestPathname(request: Request): string {
  return getRequestUrl(request).pathname
}

export function cacheRequestUrl(request: Request, url: URL): void {
  requestUrlCache.set(request, url)
}
