// fallow-ignore-file unused-file
import { Type, createSchema } from './typebox'
import { id, slug, timestamp } from './common'
import { fieldType } from './field-types'


export const fieldDefinition = createSchema(
  Type.Object({
    name: Type.String(),
    type: fieldType,
    required: Type.Boolean(),
    localizable: Type.Boolean(),
    options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    renamedFrom: Type.Optional(Type.String()),
    defaultValue: Type.Optional(Type.Unknown()),
  })
)

export type FieldDefinition = typeof fieldDefinition.infer

export const collectionDefinition = createSchema(
  Type.Object({
    id,
    name: Type.String(),
    slug,
    singleton: Type.Boolean(),
    fields: Type.Array(fieldDefinition),
    defaultLocale: Type.String(),
    supportedLocales: Type.Array(Type.String()),
    displayName: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    icon: Type.Optional(Type.String()),
    color: Type.Optional(Type.String()),
    listFields: Type.Optional(Type.Array(Type.String())),
    searchFields: Type.Optional(Type.Array(Type.String())),
    defaultSort: Type.Optional(Type.String()),
    defaultSortOrder: Type.Optional(Type.Union([Type.Literal('asc'), Type.Literal('desc')])),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
)

export type CollectionDefinition = typeof collectionDefinition.infer
