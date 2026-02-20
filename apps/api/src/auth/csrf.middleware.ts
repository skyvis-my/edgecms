const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const CSRF_COOKIE_NAME = 'csrf_token'
const encoder = new TextEncoder()

export function requiresCsrf(pathname: string, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false
  return pathname.startsWith('/api/admin/') || pathname.includes('/admin/')
}

function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a)
  const bBytes = encoder.encode(b)
  if (aBytes.byteLength !== bBytes.byteLength) return false
  let mismatch = 0
  for (let i = 0; i < aBytes.byteLength; i++) {
    mismatch |= aBytes[i]! ^ bBytes[i]!
  }
  return mismatch === 0
}

export function validateCsrfToken(request: Request): boolean {
  const headerToken = request.headers.get('x-csrf-token')?.trim()
  if (!headerToken) return false

  const cookieHeader = request.headers.get('cookie')
  if (!cookieHeader) return false

  const cookieToken = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${CSRF_COOKIE_NAME}=`))
    ?.slice(CSRF_COOKIE_NAME.length + 1)
    ?.trim()

  if (!cookieToken) return false
  return timingSafeEqual(cookieToken, headerToken)
}
