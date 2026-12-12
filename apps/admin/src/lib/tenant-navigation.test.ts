import { expect, it, mock } from 'bun:test'
import { Route } from '../routes/_authenticated/tenants/$tenantSlug'
import { ACTIVE_TENANT_STORAGE_KEY, TENANT_SWITCH_EVENT } from './tenant-storage'

it('preserves active queries and tokens on same-tenant navigation, switching once on a real change', () => {
  const changed = mock(() => {})
  const navigate = (tenantSlug: string, preload = false) => Route.options.beforeLoad!({
    params: { tenantSlug },
    location: { pathname: `/tenants/${tenantSlug}/collections` },
    preload,
  } as Parameters<NonNullable<typeof Route.options.beforeLoad>>[0])
  localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
  window.addEventListener(TENANT_SWITCH_EVENT, changed)
  try {
    navigate('acme')
    navigate('other', true)
    expect(changed).not.toHaveBeenCalled()
    expect(localStorage.getItem(ACTIVE_TENANT_STORAGE_KEY)).toBe('acme')
    navigate('other')
    expect(changed).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(ACTIVE_TENANT_STORAGE_KEY)).toBe('other')
  } finally {
    window.removeEventListener(TENANT_SWITCH_EVENT, changed)
    localStorage.removeItem(ACTIVE_TENANT_STORAGE_KEY)
  }
})
