function normalizeRole(role: unknown): string {
  if (typeof role !== 'string') return ''

  return role
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '')
}

export function hasSuperAdminRole(role: unknown): boolean {
  return normalizeRole(role) === 'superadmin'
}

export function hasGlobalAdminAccess(role: unknown): boolean {
  const normalizedRole = normalizeRole(role)
  return normalizedRole === 'admin' || normalizedRole === 'superadmin'
}
