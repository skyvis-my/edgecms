import { afterEach, describe, expect, it, vi } from 'bun:test'
import {
  bumpAuthRevision,
  getAuthRevision,
  getGlobalAuthRevision,
  isGlobalRevisionRevoked,
  isRevisionFresh,
  readAuthRevision,
} from '../../auth/auth-revision'
import { resolveFastPathActor } from '../../auth/access-token-guard'
import { getMetric, resetMetrics } from '@/observability/metrics'
import type { AccessTokenClaims } from '../../auth/jwt'

const AGED_IAT = Math.floor(Date.now() / 1000) - 120

function outageKv(): KVNamespace {
  return {
    get: async () => {
      throw new Error('KV unavailable')
    },
    put: async () => {},
  } as unknown as KVNamespace
}

function missingKv(): KVNamespace {
  return {
    get: async () => null,
    put: async () => {},
  } as unknown as KVNamespace
}

function agedTenantClaims(): AccessTokenClaims {
  return {
    sub: 'u-1',
    role: 'editor',
    tid: 'tenant-1',
    tsl: 'acme',
    trl: 'editor',
    rv: 0,
    pv: 0,
    iat: AGED_IAT,
  }
}

function agedGlobalClaims(): AccessTokenClaims {
  return { sub: 'u-1', role: 'admin', sa: 1, iat: AGED_IAT, grv: 0 }
}

afterEach(() => {
  vi.restoreAllMocks()
  resetMetrics()
})

describe('r3b revision fail-open policy (defect 2)', () => {
  it('classifies KV read outcomes instead of collapsing them to undefined', async () => {
    expect((await readAuthRevision(outageKv(), 'u-1', 'tenant-1')).status).toBe('error')
    expect((await readAuthRevision(missingKv(), 'u-1', 'tenant-1')).status).toBe('missing')
    expect((await readAuthRevision(undefined, 'u-1', 'tenant-1')).status).toBe('unconfigured')

    const store = new Map([['authrev:v1:u-1:tenant-1', '3']])
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async () => {},
    } as unknown as KVNamespace
    const ok = await readAuthRevision(kv, 'u-1', 'tenant-1')
    expect(ok.status).toBe('value')
    expect(ok.value).toBe(3)
  })

  it('fails CLOSED when the KV revocation read errors', async () => {
    const result = await resolveFastPathActor({
      claims: agedTenantClaims(),
      tenantSlug: 'acme',
      kv: outageKv(),
    })
    expect(result.kind).toBe('stale')

    const globalResult = await resolveFastPathActor({
      claims: agedGlobalClaims(),
      tenantSlug: undefined,
      kv: outageKv(),
    })
    expect(globalResult.kind).toBe('stale')
  })

  it('stays open on a genuine key miss and on a missing CACHE binding', async () => {
    expect(
      (await resolveFastPathActor({ claims: agedTenantClaims(), tenantSlug: 'acme', kv: missingKv() })).kind
    ).toBe('hit')
    expect(
      (await resolveFastPathActor({ claims: agedGlobalClaims(), tenantSlug: undefined, kv: missingKv() })).kind
    ).toBe('hit')
    expect(
      (await resolveFastPathActor({ claims: agedTenantClaims(), tenantSlug: 'acme', kv: undefined })).kind
    ).toBe('hit')
  })

  it('is loud and counted on the outage path (cdn-purge convention)', async () => {
    resetMetrics()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await resolveFastPathActor({
      claims: agedTenantClaims(),
      tenantSlug: 'acme',
      kv: outageKv(),
    })

    const logged = warn.mock.calls.map((call) => String(call[0]))
    expect(logged.some((line) => line.includes('auth_revision_read_failed'))).toBe(true)
    expect(getMetric('auth_revision_read_failed_total', { key: 'auth' })).toBeGreaterThan(0)
  })

  it('counts and warns when a bump write fails, and still returns a value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const kv = {
      get: async () => '1',
      put: async () => {
        throw new Error('KV write unavailable')
      },
    } as unknown as KVNamespace

    await expect(bumpAuthRevision(kv, 'u-1', 'tenant-1')).resolves.toBe(2)
    const logged = warn.mock.calls.map((call) => String(call[0]))
    expect(logged.some((line) => line.includes('auth_revision_bump_failed'))).toBe(true)
    expect(getMetric('auth_revision_bump_failed_total', { key: 'auth' })).toBe(1)
  })

  it('keeps the legacy number-shaped inputs working for isRevisionFresh', () => {
    expect(isRevisionFresh({ tokenRv: 1, storedRv: 2 })).toBe(false)
    expect(isRevisionFresh({ tokenRv: 2, storedRv: 2 })).toBe(true)
    expect(isRevisionFresh({ tokenRv: 1 })).toBe(true)
    expect(isRevisionFresh({ tokenRv: 1, storedRv: { status: 'error' } })).toBe(false)
    expect(isRevisionFresh({ tokenRv: 1, storedRv: { status: 'missing' } })).toBe(true)
    expect(isGlobalRevisionRevoked({ storedGrv: { status: 'value', value: 1 } })).toBe(true)
    expect(isGlobalRevisionRevoked({ tokenGrv: 1, storedGrv: { status: 'value', value: 1 } })).toBe(false)
  })

  it('still exposes the number-or-unknown helpers used by minting code', async () => {
    expect(await getAuthRevision(outageKv(), 'u-1', 'tenant-1')).toBeUndefined()
    expect(await getGlobalAuthRevision(missingKv(), 'u-1')).toBeUndefined()
  })
})
