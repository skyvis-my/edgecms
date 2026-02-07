const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const CSRF_COOKIE_NAME = 'csrf_token'

export function requiresCsrf(pathname: string, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false
  return pathname.startsWith('/api/admin/') || pathname.includes('/admin/')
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
  return cookieToken === headerToken
}
