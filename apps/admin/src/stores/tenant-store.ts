import { create } from 'zustand'
import {
  ACTIVE_TENANT_STORAGE_KEY,
  TENANT_SWITCH_EVENT,
  getCurrentTenantSlug,
  setCurrentTenantSlug,
} from '@/lib/tenant-storage'

type TenantStoreState = {
  tenantSlug: string | null
  setTenantSlug: (tenantSlug: string | null) => void
}

/**
 * Reactive view over lib/tenant-storage (the single source of truth).
 * Writes go through tenant-storage; the store stays in sync with switches
 * made elsewhere (tenant switcher, routes, other tabs) via the switch event
 * and cross-tab storage events, so it can never drift from storage.
 */
export const useTenantStore = create<TenantStoreState>((set) => ({
  tenantSlug: getCurrentTenantSlug(),
  setTenantSlug: (tenantSlug) => {
    setCurrentTenantSlug(tenantSlug)
    set({ tenantSlug })
  },
}))

if (typeof window !== 'undefined') {
  window.addEventListener(TENANT_SWITCH_EVENT, (event) => {
    const detail = (event as CustomEvent<{ slug: string | null }>).detail
    useTenantStore.setState({ tenantSlug: detail?.slug ?? getCurrentTenantSlug() })
  })
  window.addEventListener('storage', (event) => {
    if (event.key === ACTIVE_TENANT_STORAGE_KEY) {
      useTenantStore.setState({ tenantSlug: getCurrentTenantSlug() })
    }
  })
}