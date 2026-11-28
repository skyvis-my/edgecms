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
