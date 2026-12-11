import { assertOptionalJwtHs256Secret } from './secret-placeholders'

type JwtPayload = {
  sub?: string
  iss?: string
  aud?: string | string[]
  exp?: number
  nbf?: number
  iat?: number
  [key: string]: unknown
}

type JwtHeader = {
  alg?: string
  typ?: string
  [key: string]: unknown
}

export type JwtValidationConfig = {
  secret?: string
  issuer?: string
  audience?: string
  required?: boolean
}

export type AccessTokenClaims = {
  sub: string
  role?: string
  tid?: string
  tsl?: string
  trl?: string
  rv?: number
  pv?: number
  /** Revision of the users GLOBAL role; revokes role/admin demotion. */
  grv?: number
  email?: string
  /** 1 only when the minting session proved `user.emailVerified === true`. */
  ev?: number
  sa?: number
  iss?: string
  aud?: string | string[]
  exp?: number
  iat?: number
}

export type CreateAccessTokenInput = {
  sub: string
  role?: string
  tid?: string
  tsl?: string
  trl?: string
  rv?: number
  pv?: number
  grv?: number
  email?: string
  /**
   * Mint-side name for the `ev` claim. Set ONLY from a session-backed
   * `user.emailVerified === true`; never from a request body or a role guess.
   * Omitting it (or passing false) emits no `ev` claim, which downstream means
   * "no verification evidence" and therefore no email-based super-admin grant.
   */
  emailVerified?: boolean
  sa?: boolean
}

export type CreateAccessTokenOptions = {
  issuer?: string
  audience?: string
  ttlSeconds?: number
  issuedAtSeconds?: number
  /**
   * BETTER_AUTH_SECRET for the distinctness assert (W5-01 P3): equal JWT and
   * auth secrets collapse two trust domains into one signing key. Bootstrap
   * enforces this for the stock worker; the mint-side assert covers
   * embedders that call createApp without bootstrap.
   */
  betterAuthSecret?: string
}

/** Default lifetime for RBAC access tokens (10 minutes). Bounds staleness. */
export const ACCESS_TOKEN_DEFAULT_TTL_SECONDS = 600

const MAX_CLAIM_STRING_LENGTH = 128

/**
 * Hard caps applied before any decode/verify work: legit access tokens are
 * ~1.6KB (claims are length-capped above; the HS256 signature is a fixed
 * 43-char base64url segment). An oversized bearer must cost O(1) to refuse,
 * not an attacker-sized base64 decode + HMAC over attacker-sized input.
 */
const MAX_ACCESS_TOKEN_LENGTH = 8192
const HS256_SIGNATURE_LENGTH = 43
/** Clock-skew tolerance for `iat` sanity (seconds). */
const MAX_CLOCK_SKEW_SECONDS = 60

/**
 * Subjects the authorization layer asserts from a principal's own role.
 * A token minted with one of these as `sub` (or an unbounded `*`) would be a
 * standing privilege primitive for anyone ever handed the signing secret,
 * so the minter refuses them outright.
 */
const RESERVED_TOKEN_SUBJECTS = new Set([
  '*',
  'all',
  'global',
  'GlobalAdminApi',
  'TenantAdminApi',
  'GlobalAdminUsers',
  'TenantAdminUsers',
])

/** Global-role vocabulary a minted access token may carry. */
const ACCESS_TOKEN_ROLE_ALLOWLIST = new Set([
  'viewer',
  'member',
  'editor',
  'admin',
  'owner',
  'superadmin',
])

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

const hmacKeyCache = new Map<string, Promise<CryptoKey>>()
// Bounded (W5-04 P3): an unbounded secret-keyed cache retains every secret
// ever signed for the isolate lifetime (incl. rotated/deleted ones) and
// would cache a rejected importKey forever. Cap with oldest-first eviction
// and delete-on-reject.
const HMAC_KEY_CACHE_MAX = 128

function cacheHmacKey(cache: Map<string, Promise<CryptoKey>>, key: string, promise: Promise<CryptoKey>): Promise<CryptoKey> {
  if (cache.size >= HMAC_KEY_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, promise)
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key)
  })
  return promise
}

function getCachedHmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  const cacheKey = `${usage}:${secret}`
  let cached = hmacKeyCache.get(cacheKey)
  if (!cached) {
    cached = cacheHmacKey(
      hmacKeyCache,
      cacheKey,
      crypto.subtle.importKey(
        'raw',
        utf8Encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        [usage]
      )
    )
  }
  return cached
}

export function __resetHmacKeyCacheForTests(): void {
  hmacKeyCache.clear()
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] as number)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncodeBytes(utf8Encoder.encode(JSON.stringify(value)))
}

async function signHs256Signature(signingInput: string, secret: string): Promise<string> {
  const key = await getCachedHmacKey(secret, 'sign')
  const signature = await crypto.subtle.sign('HMAC', key, utf8Encoder.encode(signingInput))
  return base64UrlEncodeBytes(new Uint8Array(signature))
}

/**
 * Mint a short-lived stateless RBAC access token.
 *
 * Encodes global role (+ its revision, `grv`) and single-tenant membership so
 * the hot path can authorize without D1 reads. Covers one tenant per token to
 * bound size.
 */
export async function createAccessToken(
  input: CreateAccessTokenInput,
  secret: string,
  options: CreateAccessTokenOptions = {}
): Promise<string> {
  if (!input.sub) throw new Error('createAccessToken requires sub')
  if (!secret) throw new Error('createAccessToken requires secret')
  assertOptionalJwtHs256Secret(secret, options.betterAuthSecret)
  const ttl = options.ttlSeconds ?? ACCESS_TOKEN_DEFAULT_TTL_SECONDS
  const iat = options.issuedAtSeconds ?? Math.floor(Date.now() / 1000)
  // Mint-side guards: a caller sharing the secret must not be able to mint
  // reserved subjects, arbitrary role strings, or immortal/far-future
  // lifetimes. The sole prod caller passes session-resolved values inside
  // these bounds; anything outside is a programming error, surfaced loudly.
  if (RESERVED_TOKEN_SUBJECTS.has(input.sub)) {
    throw new Error('createAccessToken sub is a reserved subject')
  }
  if (input.role !== undefined && !ACCESS_TOKEN_ROLE_ALLOWLIST.has(input.role)) {
    throw new Error(`createAccessToken role '${input.role}' is not an allowed access-token role`)
  }
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > ACCESS_TOKEN_DEFAULT_TTL_SECONDS) {
    throw new Error(
      `createAccessToken ttlSeconds must be finite and within (0, ${ACCESS_TOKEN_DEFAULT_TTL_SECONDS}]`
    )
  }
  if (!Number.isFinite(iat)) {
    throw new Error('createAccessToken issuedAt must be finite')
  }
  const payload: Record<string, unknown> = {
    sub: input.sub,
    iat,
    exp: iat + ttl,
  }
  if (options.issuer) payload.iss = options.issuer
  if (options.audience) payload.aud = options.audience
  if (input.role) payload.role = input.role
  if (input.tid) payload.tid = input.tid
  if (input.tsl) payload.tsl = input.tsl
  if (input.trl) payload.trl = input.trl
  if (typeof input.rv === 'number') payload.rv = input.rv
  if (typeof input.pv === 'number') payload.pv = input.pv
  if (typeof input.grv === 'number') payload.grv = input.grv
  if (input.email) payload.email = input.email
  // Deliberately sparse: an absent `ev` is NOT "unverified-by-default-true", it
  // is "no evidence", which downstream resolves to not-super-admin. Never mint
  // ev:1 from anything other than a verified session user.
  if (input.emailVerified === true) payload.ev = 1
  if (input.sa) payload.sa = 1

  const headerPart = base64UrlEncodeJson({ alg: 'HS256', typ: 'JWT' })
  const payloadPart = base64UrlEncodeJson(payload)
  const signaturePart = await signHs256Signature(`${headerPart}.${payloadPart}`, secret)
  return `${headerPart}.${payloadPart}.${signaturePart}`
}

function asClaimString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_CLAIM_STRING_LENGTH) return undefined
  return trimmed
}

function asRevision(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined
  return value
}

/**
 * Extract typed RBAC claims from an already signature-verified JWT payload.
 * Returns undefined when the payload is not a usable access token.
 */
export function parseAccessClaims(payload: JwtPayload | unknown): AccessTokenClaims | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  const sub = asClaimString(record.sub)
  if (!sub) return undefined
  const claims: AccessTokenClaims = { sub }
  const role = asClaimString(record.role)
  if (role) claims.role = role
  const tid = asClaimString(record.tid)
  if (tid) claims.tid = tid
  const tsl = asClaimString(record.tsl)
  if (tsl) claims.tsl = tsl
  const trl = asClaimString(record.trl)
  if (trl) claims.trl = trl
  const rv = asRevision(record.rv)
  if (rv !== undefined) claims.rv = rv
  const pv = asRevision(record.pv)
  if (pv !== undefined) claims.pv = pv
  const grv = asRevision(record.grv)
  if (grv !== undefined) claims.grv = grv
  const email = asClaimString(record.email)
  if (email) claims.email = email
  if (record.ev === 1 || record.ev === true) claims.ev = 1
  if (record.sa === 1 || record.sa === true) claims.sa = 1
  if (typeof record.iat === 'number' && Number.isFinite(record.iat)) claims.iat = record.iat
  if (typeof record.exp === 'number' && Number.isFinite(record.exp)) claims.exp = record.exp
  if (typeof record.iss === 'string') claims.iss = record.iss
  if (typeof record.aud === 'string' || Array.isArray(record.aud)) {
    claims.aud = record.aud as string | string[]
  }
  return claims
}

export type JwtValidationResult =
  | { valid: true; payload?: JwtPayload }
  | {
      valid: false
      code: 'JWT_REQUIRED' | 'JWT_INVALID'
      message: string
    }

function base64UrlToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  const binary = atob(`${normalized}${padding}`)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function decodeJson<T>(value: string): T | null {
  try {
    const bytes = base64UrlToUint8Array(value)
    const text = utf8Decoder.decode(bytes)
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

function parseBearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization')
  if (!authorization) return null
  const [scheme, token] = authorization.trim().split(/\s+/, 2)
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) return null
  return token
}

function payloadAudienceMatches(payload: JwtPayload, expectedAudience: string): boolean {
  if (typeof payload.aud === 'string') return payload.aud === expectedAudience
  if (Array.isArray(payload.aud)) return payload.aud.includes(expectedAudience)
  return false
}

async function verifyHs256Signature(
  signingInput: string,
  signaturePart: string,
  secret: string
): Promise<boolean> {
  const key = await getCachedHmacKey(secret, 'verify')

  return crypto.subtle.verify(
    'HMAC',
    key,
    base64UrlToUint8Array(signaturePart),
    new Uint8Array(utf8Encoder.encode(signingInput))
  )
}

function validateRegisteredClaims(payload: JwtPayload, config: JwtValidationConfig): string | null {
  const nowSeconds = Math.floor(Date.now() / 1000)

  // `exp` is mandatory and finite: an absent or infinite expiry would
  // otherwise authenticate forever (the minter always sets exp = iat + ttl).
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return 'JWT expiry is missing or invalid'
  }
  if (nowSeconds >= payload.exp) {
    return 'JWT has expired'
  }
  if (payload.iat !== undefined) {
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
      return 'JWT issued-at is invalid'
    }
    if (payload.iat > nowSeconds + MAX_CLOCK_SKEW_SECONDS) {
      return 'JWT issued in the future'
    }
    if (payload.exp <= payload.iat) {
      return 'JWT expiry precedes issued-at'
    }
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      return 'JWT not-before is invalid'
    }
    if (nowSeconds < payload.nbf) {
      return 'JWT is not active yet'
    }
  }
  if (config.issuer && payload.iss !== config.issuer) {
    return 'JWT issuer mismatch'
  }
  if (config.audience && !payloadAudienceMatches(payload, config.audience)) {
    return 'JWT audience mismatch'
  }
  return null
}

export async function validateRequestJwt(
  request: Request,
  config: JwtValidationConfig
): Promise<JwtValidationResult> {
  const token = parseBearerToken(request)
  if (!token) {
    if (config.required) {
      return {
        valid: false,
        code: 'JWT_REQUIRED',
        message: 'Missing bearer token',
      }
    }
    return { valid: true }
  }

  if (!config.secret) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'JWT secret is not configured',
    }
  }

  if (token.length > MAX_ACCESS_TOKEN_LENGTH) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Malformed JWT',
    }
  }

  const parts = token.split('.')
  if (parts.length !== 3) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Malformed JWT',
    }
  }

  const [headerPart, payloadPart, signaturePart] = parts
  if (!headerPart || !payloadPart || !signaturePart) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Malformed JWT',
    }
  }

  // Fixed-shape signature segment, refused before any decode work.
  if (signaturePart.length !== HS256_SIGNATURE_LENGTH) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Invalid JWT signature',
    }
  }

  // Verify BEFORE decoding the payload: header decode is unavoidable (the
  // alg pin must precede verification), but attacker-controlled payload
  // bytes must not cost a base64 decode + UTF-8 decode + JSON.parse until
  // the HMAC has authenticated them.
  const header = decodeJson<JwtHeader>(headerPart)
  if (!header) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Malformed JWT payload',
    }
  }

  if (header.alg !== 'HS256') {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Unsupported JWT algorithm',
    }
  }

  let verified = false
  try {
    verified = await verifyHs256Signature(
      `${headerPart}.${payloadPart}`,
      signaturePart,
      config.secret
    )
  } catch {
    verified = false
  }
  if (!verified) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Invalid JWT signature',
    }
  }

  const payload = decodeJson<JwtPayload>(payloadPart)
  if (!payload) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: 'Malformed JWT payload',
    }
  }

  const claimError = validateRegisteredClaims(payload, config)
  if (claimError) {
    return {
      valid: false,
      code: 'JWT_INVALID',
      message: claimError,
    }
  }

  return {
    valid: true,
    payload,
  }
}
