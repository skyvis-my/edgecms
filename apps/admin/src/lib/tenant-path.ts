export function prefixTenantPath(path: string, tenantSlug: string | null): string {
  if (!tenantSlug) {
    return path
  }

  if (!path.startsWith('/admin/')) {
    return path
  }

  if (path === '/admin/tenants' || path.startsWith('/admin/tenants/')) {
    return path
  }

  return path.replace('/admin/', `/tenants/${tenantSlug}/admin/`)
}
