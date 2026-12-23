import { timingSafeEqual } from '@/shared/utils/timing-safe-equal'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const CSRF_COOKIE_NAME = 'csrf_token'
const CSRF_TOKEN_TTL_SECONDS = 24 * 60 * 60
const encoder = new TextEncoder()

const csrfHmacKeyCache = new Map<string, Promise<CryptoKey>>()

function getCsrfHmacKey(secret: string): Promise<CryptoKey> {
  let cached = csrfHmacKeyCache.get(secret)
  if (!cached) {
    cached = crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    // R24 P3-01: bounded like the jwt caches (MAIN parity) — rotated
    // secrets must not accumulate (or cache a rejection) for the isolate.
    if (csrfHmacKeyCache.size >= 128) {
      const oldest = csrfHmacKeyCache.keys().next().value
      if (oldest !== undefined) csrfHmacKeyCache.delete(oldest)
    }
    csrfHmacKeyCache.set(secret, cached)
    cached.catch(() => {
      if (csrfHmacKeyCache.get(secret) === cached) csrfHmacKeyCache.delete(secret)
    })
  }
  return cached
}

export type CsrfCookieOptions = {
  secure: boolean
  nowSeconds?: number
}

export function requiresCsrf(pathname: string, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false
  return (
    pathname.startsWith('/api/admin/') ||
    pathname.includes('/admin/') ||
    pathname.startsWith('/api/me/')
  )
}

/**
 * Session cookie names issued by better-auth (default and secure-prefixed).
 * A request carrying one is credentialed: browsers attach it automatically,
 * so unsafe methods must pass CSRF validation regardless of path (MAIN parity).
 */
const SESSION_COOKIE_NAMES = new Set([
  'better-auth.session_token',
  // R41 PE-105: the cookie-cache cookie also proves a session to
  // better-auth; omitting it let session_data-only requests skip CSRF
  // on non-admin paths.
  'better-auth.session_data',
  '__Secure-better-auth.session_token',
  '__Secure-better-auth.session_data',
])

export function hasSessionCredentials(request: Request): boolean {
  const cookieHeader = request.headers.get('cookie')
  if (!cookieHeader) return false
  return cookieHeader.split(';').some((part) => {
    const name = part.trim().split('=')[0]?.trim()
    return name !== undefined && SESSION_COOKIE_NAMES.has(name)
  })
}

export function requiresCsrfForRequest(
  request: Request,
  pathname: string,
  method: string
): boolean {
  if (SAFE_METHODS.has(method)) return false
  // Bearer-only clients (MCP, API keys, scripts) carry no ambient cookie
  // authority to forge with. Any session cookie restores the requirement.
  if (request.headers.has('authorization') && !hasSessionCredentials(request)) return false
  return requiresCsrf(pathname, method) || hasSessionCredentials(request)
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function hmacSha256(secret: string, value: string): Promise<string> {
  const key = await getCsrfHmacKey(secret)
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value))
  return base64UrlEncode(new Uint8Array(signature))
}

function createNonce(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return base64UrlEncode(bytes)
}

function extractCsrfCookie(request: Request): string | undefined {
  const cookieHeader = request.headers.get('cookie')
  if (!cookieHeader) return undefined

  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CSRF_COOKIE_NAME}=`))
    ?.slice(CSRF_COOKIE_NAME.length + 1)
    ?.trim()
}

export async function createSignedCsrfToken(
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  nonce = createNonce()
): Promise<string> {
  const unsigned = `v1.${nowSeconds}.${nonce}`
  const signature = await hmacSha256(secret, unsigned)
  return `${unsigned}.${signature}`
}

async function isSignedCsrfTokenValid(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const parts = token.split('.')
  if (parts.length !== 4) return false
  const [version, issuedAtRaw, nonce, signature] = parts
  if (version !== 'v1' || !issuedAtRaw || !nonce || !signature) return false

  const issuedAt = Number.parseInt(issuedAtRaw, 10)
  if (!Number.isFinite(issuedAt)) return false
  if (issuedAt > nowSeconds + 60) return false
  if (nowSeconds - issuedAt > CSRF_TOKEN_TTL_SECONDS) return false

  const expectedSignature = await hmacSha256(secret, `v1.${issuedAt}.${nonce}`)
  return timingSafeEqual(expectedSignature, signature)
}

export async function validateCsrfToken(
  request: Request,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  // Empty secret fails closed (false), never via a thrown zero-length-key
  // error leaking as a 500 on the validate path.
  if (!secret) return false
  const headerToken = request.headers.get('x-csrf-token')?.trim()
  if (!headerToken) return false

  const cookieToken = extractCsrfCookie(request)
  if (!cookieToken) return false
  if (!timingSafeEqual(cookieToken, headerToken)) return false

  return isSignedCsrfTokenValid(cookieToken, secret, nowSeconds)
}

export function formatCsrfCookieHeader(token: string, options: Pick<CsrfCookieOptions, 'secure'>): string {
  return [
    `${CSRF_COOKIE_NAME}=${token}`,
    'Path=/',
    `Max-Age=${CSRF_TOKEN_TTL_SECONDS}`,
    'SameSite=Lax',
    options.secure ? 'Secure' : undefined,
  ]
    .filter(Boolean)
    .join('; ')
}

export async function buildCsrfCookieHeader(
  secret: string,
  options: CsrfCookieOptions
): Promise<string> {
  const token = await createSignedCsrfToken(secret, options.nowSeconds)
  return formatCsrfCookieHeader(token, options)
}
