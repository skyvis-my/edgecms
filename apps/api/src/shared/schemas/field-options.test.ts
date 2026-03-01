import { describe, it, expect } from 'bun:test'
import { type } from 'arktype'
import {
  textFieldOptions,
  numberFieldOptions,
  selectFieldOptions,
  referenceFieldOptions,
  baseFieldOptions,
} from './field-options'

describe('field options schemas', () => {
  it('validates text field options', () => {
    const result = textFieldOptions({
      placeholder: 'Enter title',
      helpText: 'The article title',
      minLength: 1,
      maxLength: 200,
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('validates number field options', () => {
    const result = numberFieldOptions({
      min: 0,
      max: 100,
      step: 1,
      placeholder: 'Enter count',
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('validates select field options', () => {
    const result = selectFieldOptions({
      choices: [
        { value: 'draft', label: 'Draft' },
        { value: 'published', label: 'Published' },
      ],
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('validates reference field options', () => {
    const result = referenceFieldOptions({
      referencedCollections: ['blog_posts', 'pages'],
    })
    expect(result instanceof type.errors).toBe(false)
  })
})

describe('baseFieldOptions with conditional display', () => {
  it('accepts dependsOn and showWhen fields', () => {
    const result = baseFieldOptions({
      dependsOn: 'category',
      showWhen: { operator: 'eq', value: 'blog' },
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('accepts showWhen with in operator', () => {
    const result = baseFieldOptions({
      dependsOn: 'type',
      showWhen: { operator: 'in', value: ['blog', 'article'] },
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('accepts showWhen with exists operator', () => {
    const result = baseFieldOptions({
      dependsOn: 'featured',
      showWhen: { operator: 'exists' },
    })
    expect(result instanceof type.errors).toBe(false)
  })

  it('accepts showWhen without dependsOn (schema level)', () => {
    // showWhen without dependsOn should still be valid schema-wise
    // (business logic validates the pair at form level)
    const result = baseFieldOptions({
      showWhen: { operator: 'eq', value: 'test' },
    })
    expect(result instanceof type.errors).toBe(false)
  })
})
