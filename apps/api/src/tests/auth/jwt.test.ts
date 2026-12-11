import { describe, expect, it } from 'bun:test'
import {
  ACCESS_TOKEN_DEFAULT_TTL_SECONDS,
  createAccessToken,
  validateRequestJwt,
} from '../../auth/jwt'

function base64UrlEncode(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function signHs256(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
  const body = base64UrlEncode(payload)
  const signingInput = `${header}.${body}`
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
  const signaturePart = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
  return `${header}.${body}.${signaturePart}`
}

describe('validateRequestJwt', () => {
  it('returns JWT_REQUIRED when token is required but missing', async () => {
    const request = new Request('http://localhost/api/admin/commands')
    const result = await validateRequestJwt(request, {
      secret: 'secret',
      required: true,
    })

    expect(result).toEqual({
      valid: false,
      code: 'JWT_REQUIRED',
      message: 'Missing bearer token',
    })
  })

  it('rejects token with invalid signature', async () => {
    const valid = await signHs256({ sub: 'svc', exp: Math.floor(Date.now() / 1000) + 60 }, 'good-secret')
    const request = new Request('http://localhost/api/health', {
      headers: {
        Authorization: `Bearer ${valid}`,
      },
    })
    const result = await validateRequestJwt(request, { secret: 'wrong-secret' })

    expect(result.valid).toBe(false)
    if (result.valid) throw new Error('Expected invalid JWT')
    expect(result.code).toBe('JWT_INVALID')
  })

  it('accepts a valid JWT with matching issuer and audience', async () => {
    const token = await signHs256(
      {
        sub: 'service-account',
        iss: 'edgecms',
        aud: 'admin',
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      'test-jwt-secret-at-least-32-chars'
    )
    const request = new Request('http://localhost/api/health', {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })
    const result = await validateRequestJwt(request, {
      secret: 'test-jwt-secret-at-least-32-chars',
      issuer: 'edgecms',
      audience: 'admin',
    })

    expect(result.valid).toBe(true)
  })
})

describe('createAccessToken', () => {
  it('mints a token that validates with matching issuer and audience', async () => {
    const token = await createAccessToken(
      { sub: 'u1', tid: 't1', rv: 0, pv: 0 },
      'test-jwt-secret-at-least-32-chars',
      { issuer: 'edgecms', audience: 'admin' }
    )
    const request = new Request('http://localhost/api/health', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const result = await validateRequestJwt(request, {
      secret: 'test-jwt-secret-at-least-32-chars',
      issuer: 'edgecms',
      audience: 'admin',
    })

    expect(result.valid).toBe(true)
    if (!result.valid) throw new Error('Expected valid JWT')
    expect(result.payload).toMatchObject({ sub: 'u1', tid: 't1', iss: 'edgecms', aud: 'admin' })
  })

  it('uses the default TTL when none is provided', async () => {
    expect(ACCESS_TOKEN_DEFAULT_TTL_SECONDS).toBe(600)
    const before = Math.floor(Date.now() / 1000)
    const token = await createAccessToken({ sub: 'u1' }, 'test-jwt-secret-at-least-32-chars')
    const request = new Request('http://localhost/x', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const result = await validateRequestJwt(request, { secret: 'test-jwt-secret-at-least-32-chars' })

    expect(result.valid).toBe(true)
    if (!result.valid) throw new Error('Expected valid JWT')
    const exp = result.payload?.exp as number
    expect(exp).toBeGreaterThanOrEqual(before + ACCESS_TOKEN_DEFAULT_TTL_SECONDS)
  })

  it('rejects an expired minted token', async () => {
    // Minted 30 minutes ago with the default 10-minute TTL: already expired.
    // (Negative TTLs are refused at mint time — see the mint-guard case below.)
    const issuedAt = Math.floor(Date.now() / 1000) - 1800
    const token = await createAccessToken(
      { sub: 'u1' },
      'test-jwt-secret-at-least-32-chars',
      { issuedAtSeconds: issuedAt }
    )
    const request = new Request('http://localhost/x', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const result = await validateRequestJwt(request, { secret: 'test-jwt-secret-at-least-32-chars' })

    expect(result.valid).toBe(false)
  })

  it('refuses to mint reserved subjects, unknown roles, and out-of-bounds TTLs', async () => {
    const secret = 'test-jwt-secret-at-least-32-chars'
    await expect(createAccessToken({ sub: '*' }, secret)).rejects.toThrow('reserved')
    await expect(createAccessToken({ sub: 'all' }, secret)).rejects.toThrow('reserved')
    await expect(createAccessToken({ sub: 'GlobalAdminApi' }, secret)).rejects.toThrow('reserved')
    await expect(createAccessToken({ sub: 'u1', role: 'superuser' }, secret)).rejects.toThrow('role')
    await expect(
      createAccessToken({ sub: 'u1' }, secret, { ttlSeconds: -10 })
    ).rejects.toThrow('ttlSeconds')
    await expect(
      createAccessToken({ sub: 'u1' }, secret, { ttlSeconds: 3600 })
    ).rejects.toThrow('ttlSeconds')
    await expect(
      createAccessToken({ sub: 'u1' }, secret, { ttlSeconds: Number.POSITIVE_INFINITY })
    ).rejects.toThrow('ttlSeconds')
  })

  it('rejects tokens without a finite exp, with future iat, and oversized tokens', async () => {
    const secret = 'test-jwt-secret-at-least-32-chars'
    const now = Math.floor(Date.now() / 1000)
    const noExp = await signHs256({ sub: 'u1', iat: now }, secret)
    const futureIat = await signHs256({ sub: 'u1', iat: now + 3600, exp: now + 7200 }, secret)
    const infiniteExp = await signHs256({ sub: 'u1', iat: now, exp: Number.POSITIVE_INFINITY }, secret)
    for (const token of [noExp, futureIat, infiniteExp]) {
      const request = new Request('http://localhost/x', {
        headers: { Authorization: `Bearer ${token}` },
      })
      const result = await validateRequestJwt(request, { secret })
      expect(result.valid).toBe(false)
    }
    const mint = await createAccessToken({ sub: 'u1' }, secret)
    const oversized = new Request('http://localhost/x', {
      headers: { Authorization: `Bearer ${mint}${'A'.repeat(9000)}` },
    })
    const oversizedResult = await validateRequestJwt(oversized, { secret })
    expect(oversizedResult.valid).toBe(false)
    // Truncated signature segment: fixed-shape refusal.
    const badSig = new Request('http://localhost/x', {
      headers: { Authorization: `Bearer ${mint.slice(0, -10)}` },
    })
    const badSigResult = await validateRequestJwt(badSig, { secret })
    expect(badSigResult.valid).toBe(false)
    if (badSigResult.valid) throw new Error('Expected invalid JWT')
    expect(badSigResult.message).toBe('Invalid JWT signature')
  })

  it('requires sub and secret', async () => {
    await expect(createAccessToken({ sub: '' }, 'test-jwt-secret-at-least-32-chars')).rejects.toThrow('sub')
    await expect(createAccessToken({ sub: 'u1' }, '')).rejects.toThrow('secret')
  })
})

describe('validateRequestJwt verification order', () => {
  it('rejects a forged signature without decoding the payload', async () => {
    const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
    // Payload part is not valid base64url JSON; if it were decoded first the
    // verdict would be "Malformed JWT payload" instead of the signature error.
    const token = `${header}.!!!not-decodable!!!.AAAA`
    const request = new Request('http://localhost/api/health', {
      headers: { Authorization: `Bearer ${token}` },
    })

    const result = await validateRequestJwt(request, { secret: 'test-jwt-secret-at-least-32-chars' })

    expect(result.valid).toBe(false)
    if (result.valid) throw new Error('Expected invalid JWT')
    expect(result.message).toBe('Invalid JWT signature')
  })

  it('treats an undecodable signature segment as an invalid signature, not a throw', async () => {
    const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
    const payload = base64UrlEncode({ sub: 'svc' })
    const token = `${header}.${payload}.***not-base64***`
    const request = new Request('http://localhost/api/health', {
      headers: { Authorization: `Bearer ${token}` },
    })

    const result = await validateRequestJwt(request, { secret: 'test-jwt-secret-at-least-32-chars' })

    expect(result.valid).toBe(false)
    if (result.valid) throw new Error('Expected invalid JWT')
    expect(result.message).toBe('Invalid JWT signature')
  })

  it('reports malformed payload only after a valid signature', async () => {
    const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
    const notJson = btoa('not json at all').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
    const signingInput = `${header}.${notJson}`
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('test-jwt-secret-at-least-32-chars'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
    const signaturePart = btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '')
    const request = new Request('http://localhost/api/health', {
      headers: { Authorization: `Bearer ${header}.${notJson}.${signaturePart}` },
    })

    const result = await validateRequestJwt(request, { secret: 'test-jwt-secret-at-least-32-chars' })

    expect(result.valid).toBe(false)
    if (result.valid) throw new Error('Expected invalid JWT')
    expect(result.message).toBe('Malformed JWT payload')
  })
})

describe('createAccessToken secret strength (ticket 3c)', () => {
  it('rejects weak or placeholder minting secrets', async () => {
    await expect(createAccessToken({ sub: 'u1' }, 's3cret')).rejects.toThrow('32')
    await expect(
      createAccessToken({ sub: 'u1' }, 'change-me-to-a-long-random-string-at-least-32-chars')
    ).rejects.toThrow('placeholder')
  })
})
