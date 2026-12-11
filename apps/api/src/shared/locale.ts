/**
 * Flatten localizable fields in entry data to a single locale value.
 *
 * For localizable fields stored as `{ en: "Hello", fr: "Bonjour" }`,
 * extracts the value for the requested locale, falling back to the
 * default locale, then null.
 */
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
  fieldIndex: LocaleFieldIndex = buildLocaleFieldIndex(fields)
): Record<string, unknown> {
  const flattened: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(data)) {
    const localizable = fieldIndex.get(key)

    if (localizable && value && typeof value === 'object' && !Array.isArray(value)) {
      const localeObj = value as Record<string, unknown>
      flattened[key] = localeObj[locale] ?? localeObj[defaultLocale] ?? null
    } else {
      flattened[key] = value
    }
  }

  return flattened
}
