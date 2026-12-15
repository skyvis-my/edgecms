import { expect, it } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import { bindQueryActor, clearQueryCache, registerQueryClient } from './query-client'
import { setCurrentTenantSlug } from './tenant-storage'

it('keeps only fresh dashboard results during an in-tab switch and purges them on logout', async () => {
  await import('./eden-client')
  const client = new QueryClient()
  registerQueryClient(client)
  setCurrentTenantSlug('alpha')
  const key = ['dashboard', 'summary', 'actor', 'id-a', 'alpha']
  const options = { meta: { dashboardReuseMs: 60_000 }, queryFn: async () => ({ entries: 14 }) }
  await client.fetchQuery({ ...options, queryKey: key })
  await client.fetchQuery({ ...options, queryKey: ['expired'] })
  client.setQueryData(['expired'], {}, { updatedAt: Date.now() - 61_000 })
  client.setQueryData(['tenant', 'alpha', 'draft'], 'private')
  setCurrentTenantSlug('beta')
  expect(client.getQueryData(key)).toEqual({ entries: 14 })
  expect(client.getQueryData(['dashboard', 'summary', 'actor', 'id-b', 'beta'])).toBeUndefined()
  expect(client.getQueryData(['tenant', 'alpha', 'draft'])).toBeUndefined()
  expect(client.getQueryData(['expired'])).toBeUndefined()
  clearQueryCache()
  expect(client.getQueryCache().getAll()).toHaveLength(0)
})

it('invalidates totals after a successful content write, but not a search or failed save', async () => {
  const { edenPost } = await import('./eden-client')
  const client = new QueryClient()
  registerQueryClient(client)
  const queryKey = ['dashboard', 'summary', 'actor', 'id-a', 'alpha']
  await client.fetchQuery({
    queryKey,
    meta: { dashboardReuseMs: 60_000, dashboardSummary: true },
    queryFn: async () => ({ entries: 14 }),
  })
  client.setQueryData(['health'], { status: 'ok' })
  const original = globalThis.fetch
  try {
    globalThis.fetch = (async () => Response.json({})) as typeof fetch
    await edenPost('/admin/assets/search', {})
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)
    globalThis.fetch = (async () => Response.json({}, { status: 403 })) as typeof fetch
    await expect(edenPost('/admin/entries', {})).rejects.toThrow()
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(false)
    globalThis.fetch = (async () => Response.json({})) as typeof fetch
    await edenPost('/admin/entries', {})
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true)
    expect(client.getQueryState(['health'])?.isInvalidated).toBe(false)
  } finally {
    globalThis.fetch = original
    clearQueryCache()
  }
})

it('purges global workspace results on a different login or a role change', () => {
  const client = new QueryClient()
  registerQueryClient(client)
  bindQueryActor('one', 'admin')
  client.setQueryData(['tenants'], ['private'])
  bindQueryActor('one', 'admin')
  expect(client.getQueryData(['tenants'])).toEqual(['private'])
  bindQueryActor('two', 'admin')
  expect(client.getQueryData(['tenants'])).toBeUndefined()
  client.setQueryData(['tenants'], ['private'])
  bindQueryActor('two', 'viewer')
  expect(client.getQueryData(['tenants'])).toBeUndefined()
})
