/**
 * Round-5 lane d3 — what the `grv` channel IS, pinned so the wrong wiring stays wrong.
 *
 * The round-5 brief described `grv` as possibly instance-wide ("bumping a global
 * key on one user's sign-out would invalidate EVERY minted bearer token on the
 * worker"). That premise is false against the code:
 * `globalAuthRevisionKey(userId)` = `authrev:v1:<userId>:*global*`
 * (auth-revision.ts:51-57), i.e. one key per user, and app.ts:315 stamps the
 * claim from that user's own revision. `grv` is a per-user epoch for the user's
 * GLOBAL role, not a worker-wide kill switch.
 *
 * What the pin below establishes, in order:
 *  1. user isolation — bumping u-1 cannot touch u-2's tokens;
 *  2. an aged u-1 token goes stale on the bump (the <=60s path works once a
 *     producer exists);
 *  3. the SAME principal recovers by refreshing — the mint reads the live revision
 *     (app.ts:319) — so a bump revokes *stale* tokens, not a cooperative client.
 *     Wiring sign-out to `bumpGlobalAuthRevision` would therefore buy no
 *     revocation for the signed-out user's other devices; it would only force a
 *     token refresh on them;
 *  4. channel independence — the per-user+tenant `rv` bump does not reach a
 *     global-only token, which is exactly why a global-role change needs `grv`
 *     and cannot be covered by `bumpAuthRevision`.
 */
import { describe, expect, it } from 'bun:test'
import {
  bumpAuthRevision,
  bumpGlobalAuthRevision,
  getAuthRevision,
  getGlobalAuthRevision,
} from '../../auth/auth-revision'
import { resolveFastPathActor } from '../../auth/access-token-guard'
import type { AccessTokenClaims } from '../../auth/jwt'

const AGED_IAT = Math.floor(Date.now() / 1000) - 120

function createTrackedKv(store = new Map<string, string>()) {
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

function globalClaims(sub: string, grv?: number): AccessTokenClaims {
  const claims: AccessTokenClaims = { sub, role: 'admin', sa: 1, iat: AGED_IAT }
  if (grv !== undefined) claims.grv = grv
  return claims
}

describe('grv channel scope (per-user global-role epoch, not instance-wide)', () => {
  it('isolates users: one bump cannot reach another user global token', async () => {
    const { kv } = createTrackedKv()
    await bumpGlobalAuthRevision(kv, 'u-1')

    expect((await resolveFastPathActor({ claims: globalClaims('u-1'), tenantSlug: undefined, kv })).kind).toBe(
      'stale'
    )
    expect((await resolveFastPathActor({ claims: globalClaims('u-2'), tenantSlug: undefined, kv })).kind).toBe(
      'hit'
    )
    expect(await getGlobalAuthRevision(kv, 'u-2')).toBeUndefined()
  })

  it('writes a user-scoped key and nothing shared', async () => {
    const { kv, writes } = createTrackedKv()
    await bumpGlobalAuthRevision(kv, 'u-1')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('u-1')
    // No wildcard/shared segment: the key names the principal it governs.
    expect(writes[0]).not.toBe('authrev:v1:*global*')
    expect(writes[0]!.split(':')).toContain('u-1')
  })

  it('revokes an aged token but a refresh recovers it (so a bump is not a logout)', async () => {
    const { kv } = createTrackedKv()
    const bumped = await bumpGlobalAuthRevision(kv, 'u-1')

    const aged = await resolveFastPathActor({
      claims: globalClaims('u-1', bumped - 1),
      tenantSlug: undefined,
      kv,
    })
    expect(aged.kind).toBe('stale')

    // This is what the client does on TOKEN_STALE: GET /api/auth/access-token
    // mints from the live revision (app.ts:319), so the same principal is
    // admitted again. A bump cannot retire a token a user can re-mint.
    const live = (await getGlobalAuthRevision(kv, 'u-1')) ?? 0
    const refreshed = await resolveFastPathActor({
      claims: globalClaims('u-1', live),
      tenantSlug: undefined,
      kv,
    })
    expect(refreshed.kind).toBe('hit')
  })

  it('keeps the tenant rv channel unable to retire a global-only token', async () => {
    const { kv } = createTrackedKv()
    await bumpAuthRevision(kv, 'u-1', 'tenant-1')
    expect(await getAuthRevision(kv, 'u-1', 'tenant-1')).toBe(1)
    expect(await getGlobalAuthRevision(kv, 'u-1')).toBeUndefined()

    // access-token-guard.ts:103-107 checks only grv on the global path, so a
    // tenant membership change cannot be the answer for global tokens.
    expect((await resolveFastPathActor({ claims: globalClaims('u-1', 0), tenantSlug: undefined, kv })).kind).toBe(
      'hit'
    )
  })

  it('still revokes tenant-scoped tokens of the bumped user only', async () => {
    const { kv } = createTrackedKv()
    const tenantClaims = (sub: string): AccessTokenClaims => ({
      sub,
      role: 'admin',
      tid: 'tenant-1',
      tsl: 'acme',
      trl: 'admin',
      rv: 0,
      pv: 0,
      iat: AGED_IAT,
      grv: 0,
    })
    await bumpGlobalAuthRevision(kv, 'u-1')

    expect((await resolveFastPathActor({ claims: tenantClaims('u-1'), tenantSlug: 'acme', kv })).kind).toBe(
      'stale'
    )
    expect((await resolveFastPathActor({ claims: tenantClaims('u-2'), tenantSlug: 'acme', kv })).kind).toBe('hit')
  })
})
