import { cacheRequestUrl, getRequestUrl } from '@/shared/utils/request-url'

type RequestEntryPoints = {
  fetch: (request: Request, ...args: unknown[]) => unknown
  handle: (request: Request) => Promise<Response>
}

/**
 * Shape table for the `:variant.:format` alias routes, replacing three
 * near-identical branch bodies (the same match → split → rebuild logic).
 * fixed = (segment index, required value) pairs; last = index of the
 * `variant.format` segment.
 */
type AssetPathShape = {
  length: number
  fixed: Array<[number, string]>
  last: number
  build: (parts: string[], variant: string, format: string) => string
}

const ASSET_PATH_SHAPES: AssetPathShape[] = [
  {
    // /api/public/assets/:assetId/:variant.:format
    length: 6,
    fixed: [[1, 'api'], [2, 'public'], [3, 'assets']],
    last: 5,
    build: (parts, variant, format) =>
      `/api/public/assets/${parts[4] ?? ''}/${variant}/${format}`,
  },
  {
    // /api/tenants/:tenantSlug/public/assets/:assetId/:variant.:format
    length: 8,
    fixed: [[1, 'api'], [2, 'tenants'], [4, 'public'], [5, 'assets']],
    last: 7,
    build: (parts, variant, format) =>
      `/api/tenants/${parts[3] ?? ''}/public/assets/${parts[6] ?? ''}/${variant}/${format}`,
  },
  {
    // /api/tenants/:tenantSlug/api/public/assets/:assetId/:variant.:format
    length: 9,
    fixed: [[1, 'api'], [2, 'tenants'], [4, 'api'], [5, 'public'], [6, 'assets']],
    last: 8,
    build: (parts, variant, format) =>
      `/api/tenants/${parts[3] ?? ''}/api/public/assets/${parts[7] ?? ''}/${variant}/${format}`,
  },
]

function splitVariantFormat(last: string): { variant: string; format: string } | null {
  const lastDot = last.lastIndexOf('.')
  if (lastDot > 0 && lastDot < last.length - 1) {
    return { variant: last.slice(0, lastDot), format: last.slice(lastDot + 1) }
  }
  return null
}

function rewriteAssetPath(pathname: string): string {
  if (!pathname.includes('/assets/')) return pathname
  const parts = pathname.split('/')
  for (const shape of ASSET_PATH_SHAPES) {
    if (parts.length !== shape.length) continue
    if (!shape.fixed.every(([index, value]) => parts[index] === value)) continue
    const split = splitVariantFormat(parts[shape.last] ?? '')
    if (!split) continue
    return shape.build(parts, split.variant, split.format)
  }
  return pathname
}

export function rewritePublicAssetFormatRequest(request: Request): Request {
  if (!request.url.includes('/assets/')) return request
  const url = getRequestUrl(request)
  const rewritten = rewriteAssetPath(url.pathname)
  if (rewritten === url.pathname) return request
  const rewrittenHref = `${url.origin}${rewritten}${url.search}`
  const rewrittenUrl = new URL(rewrittenHref)
  const rewrittenRequest = new Request(rewrittenHref, request)
  cacheRequestUrl(rewrittenRequest, rewrittenUrl)
  return rewrittenRequest
}

/**
 * Resolve the pre-wrapper implementation of `fetch`/`handle`: own value
 * (bound), else a prototype-chain getter, else the internal alias/fallback.
 * Previously two copies (getSuperFetch/getSuperHandle) differing only in
 * property names.
 */
function resolveSuperMethod<M>(
  app: object,
  methodName: 'fetch' | 'handle',
  ownDesc: PropertyDescriptor | undefined,
  internalName: 'fetchFn' | '_handle'
): M {
  if (ownDesc?.value) {
    return ownDesc.value.bind(app)
  }
  let proto = Object.getPrototypeOf(app)
  while (proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, methodName)
    if (desc?.get) {
      return desc.get.call(app)
    }
    proto = Object.getPrototypeOf(proto)
  }
  const bag = app as unknown as Record<string, unknown>
  return (bag[internalName] ?? ownDesc?.value ?? bag[methodName]) as M
}

export function applyPublicAssetFormatAliases<T extends RequestEntryPoints>(app: T): T {
  const ownFetchDesc = Object.getOwnPropertyDescriptor(app, 'fetch')
  const ownHandleDesc = Object.getOwnPropertyDescriptor(app, 'handle')

  const getSuperFetch = (): ((req: Request, ...args: unknown[]) => unknown) =>
    resolveSuperMethod(app, 'fetch', ownFetchDesc, 'fetchFn')

  const getSuperHandle = (): ((req: Request) => Promise<Response>) =>
    resolveSuperMethod(app, 'handle', ownHandleDesc, '_handle')

  Object.defineProperty(app, 'handle', {
    get() {
      const superHandle = getSuperHandle()
      return (request: Request) => superHandle(rewritePublicAssetFormatRequest(request))
    },
    configurable: true,
  })
  Object.defineProperty(app, 'fetch', {
    get() {
      const superFetch = getSuperFetch()
      return (request: Request, ...args: unknown[]) =>
        superFetch(rewritePublicAssetFormatRequest(request), ...args)
    },
    configurable: true,
  })

  return app
}
