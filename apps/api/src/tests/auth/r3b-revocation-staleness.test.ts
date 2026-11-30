import { describe, expect, it } from 'bun:test'
import {
  bumpGlobalAuthRevision,
  getGlobalAuthRevision,
  readGlobalAuthRevision,
} from '../../auth/auth-revision'
import { resolveFastPathActor } from '../../auth/access-token-guard'
import type { AccessTokenClaims } from '../../auth/jwt'

function createKv(store: Map<string, string> = new Map()): KVNamespace {
  return {
    get: async (key: string) => (store.has(key) ? (store.get(key) as string) : null),
    put: async (key: string, value: string) => {
      store.set(key, value)
    },
  } as unknown as KVNamespace
}

function createTrackedKv(store: Map<string, string> = new Map()) {
  const writes: string[] = []
  const kv = {
    get: async (key: string) => (store.has(key) ? (store.get(key) as string) : null),
    put: async (key: string, value: string) => {
      writes.push(key)
      store.set(key, value)
    },
  } as unknown as KVNamespace
  return { kv, writes, store }
}

const AGED_IAT = Math.floor(Date.now() / 1000) - 120

function globalClaims(extra: Partial<AccessTokenClaims> = {}): AccessTokenClaims {
  return { sub: 'u-1', role: 'admin', sa: 1, iat: AGED_IAT, ...extra }
}

describe('r3b global-role revocation (defect 1)', () => {
  it('exposes a global revision key that bumps monotonically and isolates users', async () => {
    const kv = createKv()
    expect(await getGlobalAuthRevision(kv, 'u-1')).toBeUndefined()

    expect(await bumpGlobalAuthRevision(kv, 'u-1')).toBe(1)
    expect(await bumpGlobalAuthRevision(kv, 'u-1')).toBe(2)
    expect(await getGlobalAuthRevision(kv, 'u-1')).toBe(2)
    expect(await getGlobalAuthRevision(kv, 'u-2')).toBeUndefined()
  })

  it('keeps the global key disjoint from every tenant authrev key', async () => {
    const { kv, writes } = createTrackedKv()
    await bumpGlobalAuthRevision(kv, 'u-1')
    const globalKeys = [...writes]
    expect(globalKeys.length).toBe(1)
    expect(globalKeys[0]).toContain('u-1')

    const { bumpAuthRevision } = await import('../../auth/auth-revision')
    await bumpAuthRevision(kv, 'u-1', 'tenant-1')
    expect(writes[0]).not.toBe(writes[1])
    expect(writes[0]).not.toContain('tenant-1')
  })

  it('rejects an aged global-only token after a global bump (no dead branch)', async () => {
    const kv = createKv()
    const before = await resolveFastPathActor({ claims: globalClaims({ grv: 0 }), tenantSlug: undefined, kv })
    expect(before.kind).toBe('hit')

    await bumpGlobalAuthRevision(kv, 'u-1')

    const after = await resolveFastPathActor({ claims: globalClaims({ grv: 0 }), tenantSlug: undefined, kv })
    expect(after.kind).toBe('stale')
  })

  it('accepts a global token whose embedded global revision matches the stored one', async () => {
    const kv = createKv()
    const current = await bumpGlobalAuthRevision(kv, 'u-1')
    const result = await resolveFastPathActor({ claims: globalClaims({ grv: current }), tenantSlug: undefined, kv })
    expect(result.kind).toBe('hit')
  })

  it('does not query KV for young global tokens (zero-I/O fast path preserved)', async () => {
    let reads = 0
    const kv = {
      get: async () => {
        reads += 1
        return null
      },
      put: async () => {},
    } as unknown as KVNamespace
    const result = await resolveFastPathActor({
      claims: globalClaims({ iat: Math.floor(Date.now() / 1000), grv: 0 }),
      tenantSlug: undefined,
      kv,
    })
    expect(result.kind).toBe('hit')
    expect(reads).toBe(0)
  })

  it('treats an aged global token with no revision claim as revoked once a bump exists', async () => {
    const kv = createKv()
    // No bump yet: nothing can prove the token is old, so it stays a hit.
    expect((await resolveFastPathActor({ claims: globalClaims(), tenantSlug: undefined, kv })).kind).toBe('hit')

    await bumpGlobalAuthRevision(kv, 'u-1')

    const after = await resolveFastPathActor({ claims: globalClaims(), tenantSlug: undefined, kv })
    expect(after.kind).toBe('stale')
  })

  it('revokes a tenant-scoped token when the users global role changes', async () => {
    const kv = createKv()
    const claims: AccessTokenClaims = {
      sub: 'u-1',
      role: 'admin',
      tid: 'tenant-1',
      tsl: 'acme',
      trl: 'admin',
      rv: 0,
      pv: 0,
      iat: AGED_IAT,
    }
    expect((await resolveFastPathActor({ claims, tenantSlug: 'acme', kv })).kind).toBe('hit')

    await bumpGlobalAuthRevision(kv, 'u-1')

    const after = await resolveFastPathActor({ claims, tenantSlug: 'acme', kv })
    expect(after.kind).toBe('stale')
  })
})
