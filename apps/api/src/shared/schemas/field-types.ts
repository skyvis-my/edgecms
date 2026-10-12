import { Type, createSchema } from './typebox'

/**
 * Supported CMS field type identifiers.
 */
export const fieldType = createSchema(
  Type.Union([
    Type.Literal('text'),
    Type.Literal('richtext'),
    Type.Literal('markdown'),
    Type.Literal('number'),
    Type.Literal('boolean'),
    Type.Literal('date'),
    Type.Literal('media'),
    Type.Literal('relation'),
    Type.Literal('json'),
    Type.Literal('array'),
    Type.Literal('select'),
    Type.Literal('email'),
    Type.Literal('url'),
    Type.Literal('slug'),
    Type.Literal('color'),
  ])
)

export type FieldType = typeof fieldType.infer

/**
 * Array of all supported field type values, useful for iteration and validation.
 */
export const FIELD_TYPES = [
  'text',
  'richtext',
  'markdown',
  'number',
  'boolean',
  'date',
  'media',
  'relation',
  'json',
  'array',
  'select',
  'email',
  'url',
  'slug',
  'color',
] as const satisfies readonly FieldType[]
