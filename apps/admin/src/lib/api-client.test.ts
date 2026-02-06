import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

/**
 * Integration tests for the apiClient tenant-scoped request interceptor.
 *
 * These tests verify that the Axios interceptor correctly applies
 * the prefixTenantPath transformation based on the active tenant slug.
 */
describe('apiClient tenant interceptor', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('should not prefix requests when no tenant is active', async () => {
    // Dynamic import to get fresh module state
    const { apiClient } = await import(`./api-client?t=${Date.now()}`)

    // Intercept the request before it goes out
    const adapter = mock(() =>
      Promise.resolve({
        data: { success: true, data: [] },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
      })
    )
    apiClient.defaults.adapter = adapter as never

    await apiClient.get('/admin/collections')

    const requestConfig = adapter.mock.calls[0][0] as { url: string }
    // URL should include the baseURL prefix
    expect(requestConfig.url).toContain('/admin/collections')
    expect(requestConfig.url).not.toContain('/tenants/')
  })

  it('should prefix admin requests when a tenant is active', async () => {
    localStorage.setItem('edgecms:active-tenant', 'acme')
    const { apiClient } = await import(`./api-client?t2=${Date.now()}`)

    const adapter = mock(() =>
      Promise.resolve({
        data: { success: true, data: [] },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
      })
    )
    apiClient.defaults.adapter = adapter as never

    await apiClient.get('/admin/collections')

    const requestConfig = adapter.mock.calls[0][0] as { url: string }
    expect(requestConfig.url).toContain('/tenants/acme/admin/collections')
  })

  it('should not prefix tenant management routes even when tenant is active', async () => {
    localStorage.setItem('edgecms:active-tenant', 'acme')
    const { apiClient } = await import(`./api-client?t3=${Date.now()}`)

    const adapter = mock(() =>
      Promise.resolve({
        data: { success: true, data: [] },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {},
      })
    )
    apiClient.defaults.adapter = adapter as never

    await apiClient.get('/admin/tenants')

    const requestConfig = adapter.mock.calls[0][0] as { url: string }
    expect(requestConfig.url).toContain('/admin/tenants')
    expect(requestConfig.url).not.toContain('/tenants/acme/')
  })
})
