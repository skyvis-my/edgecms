// fallow-ignore-file unused-file
import { Type, createSchema } from './typebox'


export const locale = createSchema(
  Type.RegExp(/^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/)
)

export type Locale = typeof locale.infer

export const localizedValue = createSchema(
  Type.Record(Type.String(), Type.Unknown())
)

export type LocalizedValue = typeof localizedValue.infer

export const localeQueryParam = createSchema(
  Type.Optional(Type.String())
)

export type LocaleQueryParam = typeof localeQueryParam.infer

/**
 * Whether a string may be used as a locale key anywhere in the system.
 * Mirrors MAIN: locale tags are interpolated into KV snapshot keys,
 * `cache_tags` rows and entry `data` objects, so the public read side must
 * reject values the write side (localeCatalog/supportedLocales) would never
 * store, instead of minting unbounded cache/tag rows from raw query input.
 */
export function isLocaleCode(value: string): boolean {
  return /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/.test(value)
}
