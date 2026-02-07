import { describe, expect, it } from 'bun:test'
import {
  buildHistoryLabel,
  extractTenantSlugFromHistoryPath,
  getTenantHistoryStorageKey,
  recordTenantHistory,
  readTenantHistory,
} from './tenant-history'

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem(key: string) {
      return store.get(key) ?? null
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
  }
}

describe('tenant-history', () => {
  it('creates tenant-aware storage keys', () => {
    expect(getTenantHistoryStorageKey('acme')).toBe('edgecms:tenant-history:acme')
    expect(getTenantHistoryStorageKey(null)).toBe('edgecms:tenant-history:global')
  })

  it('builds readable labels from route paths', () => {
    expect(buildHistoryLabel('/')).toBe('Dashboard')
    expect(buildHistoryLabel('/collections/create-singleton')).toBe('Create Singleton')
    expect(buildHistoryLabel('/tenants/acme/admin/webhooks')).toBe('Webhooks')
    expect(buildHistoryLabel('/acme/collections')).toBe('Collections')
  })

  it('extracts tenant slug from history paths', () => {
    expect(extractTenantSlugFromHistoryPath('/acme/collections')).toBe('acme')
    expect(extractTenantSlugFromHistoryPath('/collections?tenant=acme')).toBe('acme')
    expect(extractTenantSlugFromHistoryPath('/collections')).toBeNull()
  })

  it('records the latest 5 unique history entries', () => {
    const storage = createMemoryStorage()
    const key = 'edgecms:tenant-history:acme'

    recordTenantHistory(key, '/collections', storage)
    recordTenantHistory(key, '/entries', storage)
    recordTenantHistory(key, '/webhooks', storage)
    recordTenantHistory(key, '/sync', storage)
    recordTenantHistory(key, '/publishing', storage)
    recordTenantHistory(key, '/settings', storage)
    recordTenantHistory(key, '/collections', storage)

    const history = readTenantHistory(key, storage)
    expect(history.length).toBe(5)
    expect(history[0]?.path).toBe('/collections')
    expect(history.map((item) => item.path)).not.toContain('/entries')
  })

  it('records tenant-scoped history urls for global recent history', () => {
    const storage = createMemoryStorage()
    const key = 'edgecms:tenant-history:acme'

    recordTenantHistory(key, '/collections', storage, 'acme')

    const history = readTenantHistory(key, storage)
    expect(history[0]?.path).toBe('/acme/collections')
  })
})
