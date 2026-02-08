const TENANT_PATH_PREFIX = '/api/tenants/'

export function extractTenantSlug(pathname: string): string | undefined {
  if (!pathname.startsWith(TENANT_PATH_PREFIX)) return undefined
  const [, , , slug] = pathname.split('/')
  return slug || undefined
}
