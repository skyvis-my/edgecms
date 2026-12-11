import { describe, expect, it } from 'bun:test'
import {
  ACCESS_TOKEN_DEFAULT_TTL_SECONDS,
  createAccessToken,
  parseAccessClaims,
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

  it('requires sub and secret', async () => {
    await expect(createAccessToken({ sub: '' }, 'test-jwt-secret-at-least-32-chars')).rejects.toThrow('sub')
    await expect(createAccessToken({ sub: 'u1' }, '')).rejects.toThrow('secret')
  })
})

describe('validateRequestJwt verification order', () => {
  it('rejects a forged signature without decoding the payload', async () => {
    const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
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

describe('parseAccessClaims sanitization', () => {
  it('returns undefined for non-object payloads and missing/invalid subs', () => {
    expect(parseAccessClaims(undefined)).toBeUndefined()
    expect(parseAccessClaims(null)).toBeUndefined()
    expect(parseAccessClaims('token')).toBeUndefined()
    expect(parseAccessClaims(42)).toBeUndefined()
    expect(parseAccessClaims({})).toBeUndefined()
    expect(parseAccessClaims({ sub: 42 })).toBeUndefined()
    expect(parseAccessClaims({ sub: '   ' })).toBeUndefined()
    expect(parseAccessClaims({ sub: 'x'.repeat(129) })).toBeUndefined()
  })

  it('trims and bounds string claims at 128 chars', () => {
    expect(parseAccessClaims({ sub: '  u1  ' })?.sub).toBe('u1')
    expect(parseAccessClaims({ sub: 'x'.repeat(128) })?.sub).toHaveLength(128)
    expect(parseAccessClaims({ sub: 'u1', role: ' admin ' })?.role).toBe('admin')
    for (const field of ['role', 'tid', 'tsl', 'trl', 'email'] as const) {
      const badType = parseAccessClaims({ sub: 'u1', [field]: 42 }) as Record<string, unknown>
      const tooLong = parseAccessClaims({ sub: 'u1', [field]: 'y'.repeat(129) }) as Record<
        string,
        unknown
      >
      expect(badType[field]).toBeUndefined()
      expect(tooLong[field]).toBeUndefined()
    }
  })

  it('accepts only non-negative integer revisions', () => {
    for (const field of ['rv', 'pv'] as const) {
      const read = (value: unknown) =>
        (parseAccessClaims({ sub: 'u1', [field]: value }) as Record<string, unknown> | undefined)?.[
          field
        ]
      expect(read(-1)).toBeUndefined()
      expect(read(1.5)).toBeUndefined()
      expect(read('3')).toBeUndefined()
      expect(read(0)).toBe(0)
      expect(read(3)).toBe(3)
    }
  })

  it('elevates sa/mfa/ev only for numeric 1 or boolean true', () => {
    for (const flag of ['sa', 'mfa', 'ev'] as const) {
      const read = (value: unknown) =>
        (parseAccessClaims({ sub: 'u1', [flag]: value }) as Record<string, unknown> | undefined)?.[
          flag
        ]
      expect(read(1)).toBe(1)
      expect(read(true)).toBe(1)
      expect(read(0)).toBeUndefined()
      expect(read(2)).toBeUndefined()
      // String forms must never elevate privileged claims.
      expect(read('true')).toBeUndefined()
      expect(read('1')).toBeUndefined()
    }
  })

  it('keeps finite numeric iat/exp, string iss, and string-or-array aud only', () => {
    const claims = parseAccessClaims({
      sub: 'u1',
      iat: 1_700_000_000,
      exp: 1_700_000_600,
      iss: 'edgecms',
      aud: ['api', 'admin'],
    })
    expect(claims?.iat).toBe(1_700_000_000)
    expect(claims?.exp).toBe(1_700_000_600)
    expect(claims?.iss).toBe('edgecms')
    expect(claims?.aud).toEqual(['api', 'admin'])

    const dropped = parseAccessClaims({ sub: 'u1', iat: '1700000000', exp: 'x', iss: 42, aud: 42 })
    expect(dropped?.iat).toBeUndefined()
    expect(dropped?.exp).toBeUndefined()
    expect(dropped?.iss).toBeUndefined()
    expect(dropped?.aud).toBeUndefined()
    expect(parseAccessClaims({ sub: 'u1', aud: 'api' })?.aud).toBe('api')
  })
})

const JWT_SECRET = 'test-jwt-secret-at-least-32-chars'

function bearerRequest(authorization: string): Request {
  return new Request('http://localhost/api/health', { headers: { Authorization: authorization } })
}

async function expectInvalidJwt(
  token: string,
  config: { secret?: string; issuer?: string; audience?: string; required?: boolean },
  message: string
): Promise<void> {
  const result = await validateRequestJwt(bearerRequest(`Bearer ${token}`), config)
  expect(result.valid).toBe(false)
  if (result.valid) throw new Error('Expected invalid JWT')
  expect(result.code).toBe('JWT_INVALID')
  expect(result.message).toBe(message)
}

describe('validateRequestJwt transport gates', () => {
  it('accepts a missing token when JWT is not required', async () => {
    const result = await validateRequestJwt(new Request('http://localhost/api/health'), {
      secret: JWT_SECRET,
    })
    expect(result).toEqual({ valid: true })
  })

  it('refuses to verify without a configured or strong-enough secret', async () => {
    const token = await signHs256(
      { sub: 'svc', exp: Math.floor(Date.now() / 1000) + 60 },
      JWT_SECRET
    )
    await expectInvalidJwt(token, {}, 'JWT secret is not configured')
    await expectInvalidJwt(token, { secret: 'x'.repeat(31) }, 'JWT secret is not configured')
    await expectInvalidJwt(
      token,
      { secret: 'change-me-to-a-long-random-string-at-least-32-chars' },
      'JWT secret is not configured'
    )
  })

  it('rejects oversize, wrong-part-count, and empty-part tokens as malformed', async () => {
    await expectInvalidJwt('a'.repeat(8193), { secret: JWT_SECRET }, 'Malformed JWT')
    await expectInvalidJwt('abc.def', { secret: JWT_SECRET }, 'Malformed JWT')
    await expectInvalidJwt('a.b.c.d', { secret: JWT_SECRET }, 'Malformed JWT')
    const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
    await expectInvalidJwt(`${header}..${'A'.repeat(43)}`, { secret: JWT_SECRET }, 'Malformed JWT')
  })

  it('pins the algorithm: none, HS384, and missing alg are all refused', async () => {
    const payload = base64UrlEncode({ sub: 'svc' })
    for (const headerValue of [{ alg: 'none', typ: 'JWT' }, { alg: 'HS384', typ: 'JWT' }, { typ: 'JWT' }]) {
      const token = `${base64UrlEncode(headerValue)}.${payload}.${'A'.repeat(43)}`
      await expectInvalidJwt(token, { secret: JWT_SECRET }, 'Unsupported JWT algorithm')
    }
  })

  it('reports an undecodable header as malformed payload', async () => {
    const payload = base64UrlEncode({ sub: 'svc' })
    await expectInvalidJwt(
      `!!!not-base64!!!.${payload}.${'A'.repeat(43)}`,
      { secret: JWT_SECRET },
      'Malformed JWT payload'
    )
  })

  it('treats a 43-char non-base64 signature as invalid signature, not a throw', async () => {
    const header = base64UrlEncode({ alg: 'HS256', typ: 'JWT' })
    const payload = base64UrlEncode({ sub: 'svc' })
    await expectInvalidJwt(
      `${header}.${payload}.${'*'.repeat(43)}`,
      { secret: JWT_SECRET },
      'Invalid JWT signature'
    )
  })

  it('reports signature mismatch under a strong wrong secret exactly', async () => {
    const token = await signHs256(
      { sub: 'svc', exp: Math.floor(Date.now() / 1000) + 60 },
      'wrong-secret-at-least-32-characters-long'
    )
    await expectInvalidJwt(token, { secret: JWT_SECRET }, 'Invalid JWT signature')
  })

  it('treats non-bearer schemes and a bare Bearer as no token', async () => {
    const basic = await validateRequestJwt(bearerRequest('Basic abc.def.ghi'), {
      secret: JWT_SECRET,
    })
    expect(basic).toEqual({ valid: true })
    const bare = await validateRequestJwt(bearerRequest('Bearer'), { secret: JWT_SECRET })
    expect(bare).toEqual({ valid: true })
  })

  it('accepts a lowercase bearer scheme', async () => {
    const now = Math.floor(Date.now() / 1000)
    const token = await signHs256({ sub: 'svc', exp: now + 60 }, JWT_SECRET)
    const result = await validateRequestJwt(bearerRequest(`bearer ${token}`), {
      secret: JWT_SECRET,
    })
    expect(result.valid).toBe(true)
  })
})

describe('validateRegisteredClaims gates (valid signature, bad claims)', () => {
  const now = () => Math.floor(Date.now() / 1000)

  it('requires a finite numeric exp and rejects expired tokens', async () => {
    await expectInvalidJwt(
      await signHs256({ sub: 'svc' }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT expiry is missing or invalid'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: '9999999999' }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT expiry is missing or invalid'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() - 10 }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT has expired'
    )
  })

  it('rejects non-numeric iat, future iat beyond skew, and exp at or before iat', async () => {
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 7200, iat: 'now' }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT issued-at is invalid'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 7200, iat: now() + 3600 }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT issued in the future'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 10, iat: now() + 30 }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT expiry precedes issued-at'
    )
  })

  it('rejects non-numeric nbf and tokens before their not-before time', async () => {
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 7200, nbf: 'soon' }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT not-before is invalid'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 7200, nbf: now() + 3600 }, JWT_SECRET),
      { secret: JWT_SECRET },
      'JWT is not active yet'
    )
  })

  it('enforces issuer and audience, including array audiences', async () => {
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 600, iss: 'other' }, JWT_SECRET),
      { secret: JWT_SECRET, issuer: 'edgecms' },
      'JWT issuer mismatch'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 600, aud: 'other-api' }, JWT_SECRET),
      { secret: JWT_SECRET, audience: 'edgecms-api' },
      'JWT audience mismatch'
    )
    await expectInvalidJwt(
      await signHs256({ sub: 'svc', exp: now() + 600, aud: ['other-api'] }, JWT_SECRET),
      { secret: JWT_SECRET, audience: 'edgecms-api' },
      'JWT audience mismatch'
    )
    const ok = await signHs256(
      { sub: 'svc', exp: now() + 600, iss: 'edgecms', aud: ['other-api', 'edgecms-api'] },
      JWT_SECRET
    )
    const result = await validateRequestJwt(bearerRequest(`Bearer ${ok}`), {
      secret: JWT_SECRET,
      issuer: 'edgecms',
      audience: 'edgecms-api',
    })
    expect(result.valid).toBe(true)
    if (!result.valid) throw new Error('Expected valid JWT')
    expect(result.payload?.sub).toBe('svc')
  })
})

describe('createAccessToken mint guards', () => {
  it('rejects non-finite issuedAtSeconds', async () => {
    await expect(
      createAccessToken({ sub: 'u1' }, JWT_SECRET, { issuedAtSeconds: Number.NaN })
    ).rejects.toThrow('issuedAt must be finite')
    await expect(
      createAccessToken({ sub: 'u1' }, JWT_SECRET, { issuedAtSeconds: Number.POSITIVE_INFINITY })
    ).rejects.toThrow('issuedAt must be finite')
  })

  it('bounds ttlSeconds to (0, 600] and mints at the boundary', async () => {
    for (const ttlSeconds of [0, -5, 601, Number.NaN]) {
      await expect(createAccessToken({ sub: 'u1' }, JWT_SECRET, { ttlSeconds })).rejects.toThrow(
        'ttlSeconds must be finite'
      )
    }
    const atMax = await createAccessToken({ sub: 'u1' }, JWT_SECRET, {
      ttlSeconds: ACCESS_TOKEN_DEFAULT_TTL_SECONDS,
    })
    expect(atMax.split('.')).toHaveLength(3)
    const atMin = await createAccessToken({ sub: 'u1' }, JWT_SECRET, { ttlSeconds: 1 })
    expect(atMin.split('.')).toHaveLength(3)
  })

  it('rejects every reserved subject and case-mismatched roles', async () => {
    for (const sub of ['global', 'TenantAdminApi', 'GlobalAdminApi', 'TenantAdminUsers', 'GlobalAdminUsers']) {
      await expect(createAccessToken({ sub }, JWT_SECRET)).rejects.toThrow('reserved subject')
    }
    await expect(createAccessToken({ sub: 'u1', role: 'Admin' }, JWT_SECRET)).rejects.toThrow(
      'not an allowed access-token role'
    )
  })
})
