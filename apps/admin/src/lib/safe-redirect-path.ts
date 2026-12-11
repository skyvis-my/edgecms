export function safeRedirectPath(redirect: string | undefined): string {
  if (!redirect) return '/'

  const trimmed = redirect.trim()
  if (!trimmed) return '/'

  if (trimmed.startsWith('//')) return '/'

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('://')) return '/'
    return trimmed
  }

  try {
    const baseOrigin = globalThis.location?.origin
    if (!baseOrigin || baseOrigin === 'null') return '/'
    const url = new URL(trimmed)
    if (url.origin !== baseOrigin) return '/'
    return `${url.pathname}${url.search}${url.hash}` || '/'
  } catch {
    return '/'
  }
}

export function redirectPathFromLocation(location: {
  pathname?: string
  searchStr?: string
  hash?: string
  href?: string
}): string {
  if (typeof location.href === 'string' && location.href.startsWith('/')) {
    return safeRedirectPath(location.href)
  }
  const search = typeof location.searchStr === 'string' ? location.searchStr : ''
  const hash = location.hash ?? ''
  if (location.pathname) {
    return safeRedirectPath(`${location.pathname}${search}${hash}`)
  }
  return safeRedirectPath(location.href)
}
