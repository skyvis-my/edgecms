import { type } from 'arktype'

/**
 * Supported CMS field type identifiers.
 *
 * Each field type is a string literal that determines how a field's value
 * is stored, validated, and rendered in the admin UI.
 *
 * - text:     Plain text or short string content
 * - richtext: HTML or structured rich text content
 * - number:   Integer or floating-point numeric values
 * - boolean:  True/false toggle values
 * - date:     ISO 8601 date or datetime strings
 * - media:    Reference to an uploaded media asset (image, file, etc.)
 * - relation: Reference to another entry (one-to-one or one-to-many)
 * - json:     Arbitrary JSON data for flexible/unstructured content
 */
export const fieldType = type(
  "'text' | 'richtext' | 'number' | 'boolean' | 'date' | 'media' | 'relation' | 'json' | 'array'"
)

export type FieldType = typeof fieldType.infer

/**
 * Array of all supported field type values, useful for iteration and validation.
 */
export const FIELD_TYPES = [
  'text',
  'richtext',
  'number',
  'boolean',
  'date',
  'media',
  'relation',
  'json',
  'array',
] as const satisfies readonly FieldType[]
