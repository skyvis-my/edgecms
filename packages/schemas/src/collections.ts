import { Type, createSchema } from './typebox'

import { FIELD_TYPES } from './editor'

export { FIELD_TYPES, type AllFieldType } from './editor'

/**
 * Single source of truth: derive from FIELD_TYPES (editor.ts, 15 types).
 * This list previously drifted to 9 types, so managed-schema validation
 * rejected markdown/select/email/url/slug/color fields the runtime accepts.
 */
export const supportedCollectionFieldTypes = FIELD_TYPES

export const fieldType = createSchema(
  Type.Union(FIELD_TYPES.map((t) => Type.Literal(t)))
)

export const collectionField = createSchema(
  Type.Object({
    name: Type.String({ minLength: 1 }),
    type: fieldType,
    required: Type.Boolean(),
    localizable: Type.Boolean(),
    renamedFrom: Type.Optional(Type.String({ minLength: 1 })),
    defaultValue: Type.Optional(Type.Unknown()),
    options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  })
)

export const relationFieldOptions = createSchema(
  Type.Object({
    targetCollectionId: Type.String({ minLength: 1 }),
    relationType: Type.Union([
      Type.Literal('one-to-one'),
      Type.Literal('one-to-many'),
      Type.Literal('many-to-one'),
      Type.Literal('many-to-many'),
    ]),
  })
)

export const repeatableBlockOptions = createSchema(
  Type.Object({
    itemFields: Type.Array(collectionField),
    minItems: Type.Optional(Type.Integer({ minimum: 0 })),
    maxItems: Type.Optional(Type.Integer({ minimum: 1 })),
  })
)

export const collectionConfig = createSchema(
  Type.Object({
    name: Type.String({ minLength: 1 }),
    slug: Type.String({ minLength: 1 }),
    singleton: Type.Boolean(),
    fields: Type.Array(collectionField),
    defaultLocale: Type.Optional(Type.String({ minLength: 1 })),
    supportedLocales: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  })
)

export const collectionConfigSchema = collectionConfig

export type FieldType = typeof fieldType.infer
export type CollectionField = typeof collectionField.infer
export type CollectionConfig = typeof collectionConfig.infer
export type RelationFieldOptions = typeof relationFieldOptions.infer
export type RepeatableBlockOptions = typeof repeatableBlockOptions.infer
