import { type } from 'arktype'

/**
 * Field options schemas for structured field configuration.
 *
 * These schemas define the type-specific options that can be applied
 * to different field types in collection definitions.
 */

/** Show when condition for conditional field display */
export const showWhenCondition = type({
  operator: "'eq' | 'neq' | 'in' | 'not_in' | 'exists'",
  'value?': 'string | number | boolean | string[]',
})

export const baseFieldOptions = type({
  'placeholder?': 'string',
  'helpText?': 'string',
  'default?': 'string | number | boolean',
  'dependsOn?': 'string',
  'showWhen?': showWhenCondition,
})

export const textFieldOptions = type({
  '...': baseFieldOptions,
  'minLength?': 'number.integer >= 0',
  'maxLength?': 'number.integer >= 1',
  'pattern?': 'string',
  'component?': "'input' | 'textarea'",
})

export const numberFieldOptions = type({
  '...': baseFieldOptions,
  'min?': 'number',
  'max?': 'number',
  'step?': 'number',
})

export const selectFieldOptions = type({
  '...': baseFieldOptions,
  choices: type({
    value: 'string',
    label: 'string',
  }).array(),
  'multiple?': 'boolean',
})

export const referenceFieldOptions = type({
  '...': baseFieldOptions,
  'referencedCollections?': 'string[]',
})

export const mediaFieldOptions = type({
  '...': baseFieldOptions,
  'accept?': 'string[]',
  'maxSizeBytes?': 'number.integer >= 1',
})

export const arrayFieldOptions = type({
  '...': baseFieldOptions,
  'minItems?': 'number.integer >= 0',
  'maxItems?': 'number.integer >= 1',
})

export type TextFieldOptions = typeof textFieldOptions.infer
export type NumberFieldOptions = typeof numberFieldOptions.infer
export type SelectFieldOptions = typeof selectFieldOptions.infer
export type ReferenceFieldOptions = typeof referenceFieldOptions.infer
export type MediaFieldOptions = typeof mediaFieldOptions.infer
export type ArrayFieldOptions = typeof arrayFieldOptions.infer
export type ShowWhenCondition = typeof showWhenCondition.infer
