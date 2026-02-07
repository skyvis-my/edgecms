export type TenantHistoryItem = {
  path: string
  label: string
  timestamp: string
}

const MAX_HISTORY_ITEMS = 5
const KNOWN_ROUTE_ROOTS = new Set([
  'admin',
  'collections',
  'entries',
  'media',
  'publishing',
  'settings',
  'sync',
  'tenants',
  'users',
  'webhooks',
])

export function getTenantHistoryStorageKey(tenantSlug: string | null): string {
  return `edgecms:tenant-history:${tenantSlug ?? 'global'}`
}

export function buildHistoryLabel(path: string): string {
  if (path === '/') return 'Dashboard'

  const [pathname] = path.split('?')
  const rawSegments = pathname.split('/').filter(Boolean)
  const pathTenantSlug = getTenantSlugFromPathname(pathname)
  const routeSegments = pathTenantSlug ? rawSegments.slice(1) : rawSegments
  const segments = routeSegments.filter((segment) => segment !== 'tenants' && segment !== 'admin')
  const lastSegment = segments[segments.length - 1]
  if (!lastSegment) return 'Dashboard'

  return lastSegment.replace(/[-_]/g, ' ').replace(/\b\w/g, (match) => match.toUpperCase())
}

export function extractTenantSlugFromHistoryPath(path: string): string | null {
  const [pathname, queryString = ''] = path.split('?')
  const queryTenantSlug = new URLSearchParams(queryString).get('tenant')
  if (queryTenantSlug) return queryTenantSlug
  return getTenantSlugFromPathname(pathname)
}

export function readTenantHistory(
  storageKey: string,
  storage: Pick<Storage, 'getItem'> | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined
): TenantHistoryItem[] {
  if (!storage) return []
  const raw = storage.getItem(storageKey)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as TenantHistoryItem[]
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.path === 'string' &&
        typeof item.label === 'string' &&
        typeof item.timestamp === 'string'
    )
  } catch {
    return []
  }
}

export function recordTenantHistory(
  storageKey: string,
  path: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : undefined,
  tenantSlug: string | null = null
): TenantHistoryItem[] {
  if (!storage) return []

  const normalizedPath = appendTenantSlugToPath(path, tenantSlug)
  const nextItem: TenantHistoryItem = {
    path: normalizedPath,
    label: buildHistoryLabel(normalizedPath),
    timestamp: new Date().toISOString(),
  }

  const existing = readTenantHistory(storageKey, storage)
  const deduped = existing.filter((item) => item.path !== normalizedPath)
  const nextHistory = [nextItem, ...deduped].slice(0, MAX_HISTORY_ITEMS)
  storage.setItem(storageKey, JSON.stringify(nextHistory))
  return nextHistory
}

function appendTenantSlugToPath(path: string, tenantSlug: string | null): string {
  if (!tenantSlug) return path

  const [pathname, hashFragment = ''] = path.split('#')
  const [routePath, queryString = ''] = pathname.split('?')
  const normalizedRoutePath = routePath.startsWith('/') ? routePath : `/${routePath}`
  const tenantPrefix = `/${tenantSlug}`
  const pathWithTenant = normalizedRoutePath.startsWith(`${tenantPrefix}/`)
    ? normalizedRoutePath
    : normalizedRoutePath === tenantPrefix
      ? normalizedRoutePath
      : normalizedRoutePath === '/'
        ? tenantPrefix
        : `${tenantPrefix}${normalizedRoutePath}`
  const nextQuery = queryString ? `?${queryString}` : ''
  const hash = hashFragment ? `#${hashFragment}` : ''
  return `${pathWithTenant}${nextQuery}${hash}`
}

function getTenantSlugFromPathname(pathname: string): string | null {
  const rawSegments = pathname.split('/').filter(Boolean)
  const firstSegment = rawSegments[0] ?? null
  if (rawSegments.length <= 1 || !firstSegment) return null
  return KNOWN_ROUTE_ROOTS.has(firstSegment) ? null : firstSegment
}
