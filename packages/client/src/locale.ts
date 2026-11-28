export function computeFallbackChain(locale: string): string[] {
  if (!locale) return []
  const parts = locale.split('-')
  const chain: string[] = []
  for (let i = parts.length; i > 0; i--) {
    chain.push(parts.slice(0, i).join('-'))
  }
  return chain
}

export function resolveBestLocale(
  requestedLocale: string,
  availableLocales: string[],
  defaultLocale = 'en'
): string {
  if (!requestedLocale) return defaultLocale
  const availableSet = new Set(availableLocales)
  const chain = computeFallbackChain(requestedLocale)
  for (const candidate of chain) {
    if (availableSet.has(candidate)) {
      return candidate
    }
  }
  return defaultLocale
}
