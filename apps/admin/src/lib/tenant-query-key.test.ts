import { beforeEach, describe, expect, it } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import { assetsKeys } from '@/features/assets/api'
import { collectionsKeys } from '@/features/collections/api/collections-api'
import { entriesKeys } from '@/features/entries/api/entries-api'
import { pluginsKeys } from '@/features/plugins/api'
import { webhooksKeys } from '@/features/webhooks/api'
import {
  TENANT_QUERY_KEY_PREFIX,
  currentTenantQueryKey,
  tenantQueryKey,
} from './tenant-query-key'
import { setCurrentTenantSlug } from './tenant-storage'

describe('tenantQueryKey', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('includes the tenant slug in the key', () => {
    expect(tenantQueryKey('acme', 'collections')).toEqual([
      TENANT_QUERY_KEY_PREFIX,
      'acme',
      'collections',
    ])
  })

  it('produces distinct keys for different tenants', () => {
    expect(tenantQueryKey('acme', 'entries', 'list')).not.toEqual(
      tenantQueryKey('globex', 'entries', 'list')
    )
  })

  it('keeps the global (null) scope distinct from named tenants', () => {
    expect(tenantQueryKey(null, 'users')).not.toEqual(tenantQueryKey('acme', 'users'))
    expect(tenantQueryKey(null, 'users')).toEqual([TENANT_QUERY_KEY_PREFIX, null, 'users'])
  })

  it('currentTenantQueryKey reads the active tenant at call time', () => {
    setCurrentTenantSlug('acme')
    expect(currentTenantQueryKey('collections')).toEqual([TENANT_QUERY_KEY_PREFIX, 'acme', 'collections'])
    setCurrentTenantSlug('globex')
    expect(currentTenantQueryKey('collections')).toEqual([
      TENANT_QUERY_KEY_PREFIX,
      'globex',
      'collections',
    ])
  })
})

describe('feature key factories are tenant-scoped', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('scopes collections, entries, assets, webhooks, and plugins keys to the active tenant', () => {
    setCurrentTenantSlug('acme')
    expect(collectionsKeys.all).toEqual([TENANT_QUERY_KEY_PREFIX, 'acme', 'collections'])
    expect(collectionsKeys.detail('c1')).toEqual([TENANT_QUERY_KEY_PREFIX, 'acme', 'collections', 'c1'])
    expect(entriesKeys.list({ page: 2 })).toEqual([
      TENANT_QUERY_KEY_PREFIX,
      'acme',
      'entries',
      'list',
      { page: 2 },
    ])
    expect(entriesKeys.detail('e1')).toEqual([TENANT_QUERY_KEY_PREFIX, 'acme', 'entries', 'detail', 'e1'])
    expect(assetsKeys.search('hero', 'banners', 'image/')).toEqual([
      TENANT_QUERY_KEY_PREFIX,
      'acme',
      'assets',
      'search',
      'hero',
      'banners',
      'image/',
    ])
    expect(webhooksKeys.deliveries('w1')).toEqual([
      TENANT_QUERY_KEY_PREFIX,
      'acme',
      'webhooks',
      'w1',
      'deliveries',
    ])
    expect(pluginsKeys.all).toEqual([TENANT_QUERY_KEY_PREFIX, 'acme', 'plugins'])
  })

  it('re-evaluates the tenant after a switch (no module-load capture)', () => {
    setCurrentTenantSlug('acme')
    const acmeKey = collectionsKeys.all
    setCurrentTenantSlug('globex')
    const globexKey = collectionsKeys.all
    expect(acmeKey).not.toEqual(globexKey)
    expect(globexKey).toEqual([TENANT_QUERY_KEY_PREFIX, 'globex', 'collections'])
  })

  it('prefix invalidation still matches list/detail keys within the tenant', async () => {
    setCurrentTenantSlug('acme')
    const queryClient = new QueryClient()
    const listKey = entriesKeys.list({ page: 1 })
    queryClient.setQueryData(listKey, { data: [] })

    await queryClient.invalidateQueries({ queryKey: entriesKeys.all })

    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true)
  })

  it('does not match another tenant\'s cached keys', async () => {
    setCurrentTenantSlug('acme')
    const queryClient = new QueryClient()
    const acmeKey = entriesKeys.list({ page: 1 })
    queryClient.setQueryData(acmeKey, { data: [] })

    setCurrentTenantSlug('globex')
    await queryClient.invalidateQueries({ queryKey: entriesKeys.all })

    expect(queryClient.getQueryState(acmeKey)?.isInvalidated).toBe(false)
  })
})