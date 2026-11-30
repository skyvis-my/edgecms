import { describe, expect, it } from 'bun:test'
import {
  bumpGlobalAuthRevision,
  getGlobalAuthRevision,
} from '../../auth/auth-revision'
import { resolveFastPathActor } from '../../auth/access-token-guard'
import {
  createAccessToken,
  parseAccessClaims,
  validateRequestJwt,
} from '../../auth/jwt'
import type { AccessTokenClaims } from '../../auth/jwt'

/**
 * app.ts is the only place this worker mints access tokens, and the guard reads
 * `grv` for tenant-scoped tokens too (access-token-guard.ts:76). These cases pin
 * both halves of that contract: the claim must survive the mint/verify round
 * trip, and a token stamped with the current global revision must recover from a
 * bump that permanently revokes a token carrying no claim at all.
 */

const SECRET = 'test-grv-mint-secret-32-chars-ok!'
const AGED_IAT = Math.floor(Date.now() / 1000) - 120

function createKv(store: Map<string, string> = new Map()): KVNamespace {
  return {
    get: async (key: string) => (store.has(key) ? (store.get(key) as string) : null),
    put: async (key: string, value: string) => {
      store.set(key, value)
    },
  } as unknown as KVNamespace
}

async function mint(input: Parameters<typeof createAccessToken>[0]): Promise<AccessTokenClaims> {
  const token = await createAccessToken(input, SECRET)
  const result = await validateRequestJwt(
    new Request('http://localhost/api/admin/users', {
      headers: { Authorization: `Bearer ${token}` },
    }),
    { secret: SECRET }
  )
  expect(result.valid).toBe(true)
  if (!result.valid) throw new Error('Expected a valid JWT')
  const claims = parseAccessClaims(result.payload)
  expect(claims).toBeDefined()
  return claims as AccessTokenClaims
}

describe('global revision claim minting (app.ts is the only minter)', () => {
  it('carries grv through sign and verify so the guard can compare it', async () => {
    const claims = await mint({ sub: 'u-1', role: 'admin', sa: true, grv: 3 })
    expect(claims.grv).toBe(3)
  })

  it('revokes an aged global token that carries no grv once a bump exists', async () => {
    const kv = createKv()
    await bumpGlobalAuthRevision(kv, 'u-1')
    const untracked: AccessTokenClaims = {
      sub: 'u-1',
      role: 'admin',
      sa: 1,
      iat: AGED_IAT,
    }
    expect((await resolveFastPathActor({ claims: untracked, tenantSlug: undefined, kv })).kind).toBe(
      'stale'
    )
  })

  it('keeps a token stamped with the post-bump revision usable', async () => {
    const kv = createKv()
    const before = await resolveFastPathActor({
      claims: { sub: 'u-1', role: 'admin', sa: 1, iat: AGED_IAT, grv: 0 },
      tenantSlug: undefined,
      kv,
    })
    expect(before.kind).toBe('hit')

    const bumped = await bumpGlobalAuthRevision(kv, 'u-1')
    const stale = await resolveFastPathActor({
      claims: { sub: 'u-1', role: 'admin', sa: 1, iat: AGED_IAT, grv: 0 },
      tenantSlug: undefined,
      kv,
    })
    expect(stale.kind).toBe('stale')

    // This is the step the missing minter used to break: a refreshed token reads
    // the live revision, so it is no longer provably older than the bump.
    const refreshed = (await getGlobalAuthRevision(kv, 'u-1')) ?? 0
    expect(refreshed).toBe(bumped)
    const recovered = await resolveFastPathActor({
      claims: { sub: 'u-1', role: 'admin', sa: 1, iat: AGED_IAT, grv: refreshed },
      tenantSlug: undefined,
      kv,
    })
    expect(recovered.kind).toBe('hit')
  })

  it('applies the same rule to tenant-scoped tokens, which is why grv is stamped unconditionally', async () => {
    const kv = createKv()
    const tenantClaims = (grv?: number): AccessTokenClaims => {
      const claims: AccessTokenClaims = {
        sub: 'u-1',
        role: 'admin',
        tid: 't-1',
        tsl: 'acme',
        trl: 'owner',
        rv: 0,
        pv: 0,
        iat: AGED_IAT,
      }
      if (grv !== undefined) claims.grv = grv
      return claims
    }
    expect((await resolveFastPathActor({ claims: tenantClaims(), tenantSlug: 'acme', kv })).kind).toBe(
      'hit'
    )
    const bumped = await bumpGlobalAuthRevision(kv, 'u-1')
    expect(
      (await resolveFastPathActor({ claims: tenantClaims(), tenantSlug: 'acme', kv })).kind
    ).toBe('stale')
    expect(
      (await resolveFastPathActor({ claims: tenantClaims(bumped), tenantSlug: 'acme', kv })).kind
    ).toBe('hit')
  })
})
