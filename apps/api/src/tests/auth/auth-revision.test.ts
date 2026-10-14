import { describe, expect, it } from 'bun:test'
import {
  bumpAuthRevision,
  bumpPermissionRevision,
  getAuthRevision,
  getPermissionRevision,
} from '../../auth/auth-revision'

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value)
    },
  } as unknown as KVNamespace
}

describe('auth-revision', () => {
  it('returns 0 for unknown revisions', async () => {
    const kv = fakeKv()
    expect(await getAuthRevision(kv, 'u1', 't1')).toBe(0)
    expect(await getPermissionRevision(kv, 't1')).toBe(0)
  })

  it('bumps user and tenant revisions monotonically', async () => {
    const kv = fakeKv()
    expect(await bumpAuthRevision(kv, 'u1', 't1')).toBe(1)
    expect(await bumpAuthRevision(kv, 'u1', 't1')).toBe(2)
    expect(await getAuthRevision(kv, 'u1', 't1')).toBe(2)
    // Other users/tenants are independent.
    expect(await getAuthRevision(kv, 'u2', 't1')).toBe(0)
    expect(await bumpPermissionRevision(kv, 't1')).toBe(1)
    expect(await getPermissionRevision(kv, 't1')).toBe(1)
  })

  it('degrades to 0 / no-op without a KV binding', async () => {
    expect(await getAuthRevision(undefined, 'u1', 't1')).toBe(0)
    expect(await getPermissionRevision(null, 't1')).toBe(0)
    expect(await bumpAuthRevision(undefined, 'u1', 't1')).toBe(0)
    expect(await bumpPermissionRevision(undefined, 't1')).toBe(0)
  })
})
