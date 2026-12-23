export function hasSuperAdminRole(role: unknown): boolean {
  if (typeof role !== 'string') return false
  const normalizedRole = role.trim().toLowerCase().replace(/[\s_-]/g, '')
  return normalizedRole === 'superadmin'
}

export function hasGlobalAdminAccess(role: unknown): boolean {
  if (typeof role !== 'string') return false

  const normalizedRole = role
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '')

  return normalizedRole === 'admin' || normalizedRole === 'superadmin'
}
