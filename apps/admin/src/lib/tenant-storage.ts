const ACTIVE_TENANT_STORAGE_KEY = 'edgecms:active-tenant'
const TENANT_SWITCH_EVENT = 'edgecms:tenant-switch'

export function getCurrentTenantSlug(): string | null {
  if (typeof localStorage === 'undefined') {
    return null
  }
  return localStorage.getItem(ACTIVE_TENANT_STORAGE_KEY)
}

export function setCurrentTenantSlug(slug: string | null) {
  if (typeof localStorage === 'undefined') {
    return
  }
  if (slug) {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, slug)
  } else {
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(TENANT_SWITCH_EVENT, { detail: { slug } }))
  }
}

export { ACTIVE_TENANT_STORAGE_KEY, TENANT_SWITCH_EVENT }
