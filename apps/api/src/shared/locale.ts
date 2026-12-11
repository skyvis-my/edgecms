export function computeFallbackChain(
  targetLocale: string,
  defaultLocale: string,
  customFallbacks?: Record<string, string[]>
): string[] {
  const chain: string[] = []
  const seen = new Set<string>()

  const add = (loc: string | undefined) => {
    if (loc && !seen.has(loc)) {
      seen.add(loc)
      chain.push(loc)
    }
  }

  add(targetLocale)

  if (customFallbacks?.[targetLocale]) {
    for (const fb of customFallbacks[targetLocale]) {
      add(fb)
    }
  }

  const baseTag = targetLocale.includes('-') ? targetLocale.split('-')[0] : undefined
  add(baseTag)

  add(defaultLocale)

  return chain
}

export type LocaleFieldIndex = Map<string, boolean>

/** Precompute name -> localizable once per collection for hot loops. */
export function buildLocaleFieldIndex(
  fields: Array<{ name: string; localizable: boolean }>
): LocaleFieldIndex {
  return new Map(fields.map((f) => [f.name, f.localizable]))
}

export function flattenLocaleFields(
  data: Record<string, unknown>,
  fields: Array<{ name: string; localizable: boolean }>,
  locale: string,
  defaultLocale: string,
  customFallbacks?: Record<string, string[]>,
  fieldIndex: LocaleFieldIndex = buildLocaleFieldIndex(fields)
): Record<string, unknown> {
  const flattened: Record<string, unknown> = {}
  const fallbackChain = computeFallbackChain(locale, defaultLocale, customFallbacks)

  for (const [key, value] of Object.entries(data)) {
    const localizable = fieldIndex.get(key)

    if (localizable && value && typeof value === 'object' && !Array.isArray(value)) {
      const localeObj = value as Record<string, unknown>
      let resolvedValue: unknown = null
      for (const candidate of fallbackChain) {
        if (localeObj[candidate] !== undefined && localeObj[candidate] !== null) {
          resolvedValue = localeObj[candidate]
          break
        }
      }
      flattened[key] = resolvedValue
    } else {
      flattened[key] = value
    }
  }

  return flattened
}
