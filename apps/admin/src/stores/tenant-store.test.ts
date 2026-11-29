import { beforeEach, describe, expect, it } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY, setCurrentTenantSlug } from '@/lib/tenant-storage'
import { useTenantStore } from './tenant-store'

describe('tenant store derives from lib/tenant-storage', () => {
  beforeEach(() => {
    localStorage.clear()
    useTenantStore.setState({ tenantSlug: null })
  })

  it('setTenantSlug writes through to tenant-storage', () => {
    useTenantStore.getState().setTenantSlug('acme')
    expect(localStorage.getItem(ACTIVE_TENANT_STORAGE_KEY)).toBe('acme')
    expect(useTenantStore.getState().tenantSlug).toBe('acme')
  })

  it('stays in sync when the tenant is switched elsewhere (switch event)', () => {
    setCurrentTenantSlug('globex')
    expect(useTenantStore.getState().tenantSlug).toBe('globex')

    setCurrentTenantSlug(null)
    expect(useTenantStore.getState().tenantSlug).toBeNull()
  })

  it('stays in sync with cross-tab storage events', () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'other-tab-tenant')
    window.dispatchEvent(
      new window.StorageEvent('storage', {
        key: ACTIVE_TENANT_STORAGE_KEY,
        newValue: 'other-tab-tenant',
      })
    )
    expect(useTenantStore.getState().tenantSlug).toBe('other-tab-tenant')
  })
})