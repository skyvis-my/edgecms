import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { getCachedCorsOrigin, __resetCorsCacheForTests } from '../../tenants/cors-cache'

describe('getCachedCorsOrigin', () => {
  beforeEach(() => {
    __resetCorsCacheForTests()
  })

  afterEach(() => {
    __resetCorsCacheForTests()
  })

  it('calls resolver on first lookup for a tenant', async () => {
    const resolver = mock(() => Promise.resolve('https://example.com' as string | null))
    const result = await getCachedCorsOrigin('acme', resolver)
    expect(result).toBe('https://example.com')
    expect(resolver).toHaveBeenCalledTimes(1)
  })

  it('returns cached value on subsequent lookups', async () => {
    const resolver = mock(() => Promise.resolve('https://example.com' as string | null))
    await getCachedCorsOrigin('acme', resolver)
    const result = await getCachedCorsOrigin('acme', resolver)
    expect(result).toBe('https://example.com')
    expect(resolver).toHaveBeenCalledTimes(1)
  })

  it('caches null (no CORS configured)', async () => {
    const resolver = mock(() => Promise.resolve(null as string | null))
    await getCachedCorsOrigin('acme', resolver)
    await getCachedCorsOrigin('acme', resolver)
    expect(resolver).toHaveBeenCalledTimes(1)
  })

  it('caches per tenant slug', async () => {
    let callCount = 0
    const resolver = mock(() => {
      callCount++
      return Promise.resolve(
        callCount === 1 ? 'https://acme.com' : 'https://beta.com'
      ) as Promise<string | null>
    })
    await getCachedCorsOrigin('acme', resolver)
    await getCachedCorsOrigin('beta', resolver)
    expect(resolver).toHaveBeenCalledTimes(2)
  })
})
